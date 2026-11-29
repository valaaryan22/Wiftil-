'use strict';

const { Op } = require('sequelize');
const { db }            = require('../database/client');
const { writeAuditLog } = require('../utils/auditLog');
const {
  HTTP_STATUS, AUDIT_CATEGORY, AUDIT_ACTION, DATE_CHANGE_STATUS,
} = require('../constants');

// --- Helpers ------------------------------------------------------------------

function forbidden(msg) {
  const err = new Error(msg); err.statusCode = HTTP_STATUS.FORBIDDEN; throw err;
}
function notFound(msg = 'Not found') {
  const err = new Error(msg); err.statusCode = HTTP_STATUS.NOT_FOUND; throw err;
}
function badReq(msg) {
  const err = new Error(msg); err.statusCode = HTTP_STATUS.BAD_REQUEST; throw err;
}
function conflict(msg) {
  const err = new Error(msg); err.statusCode = HTTP_STATUS.CONFLICT; throw err;
}

/**
 * Resolve the notification target IDs for a date-change request.
 * - Docket  ? docket.createdById (owner); fallback to level <= 2 users
 * - Task    ? task.createdById (owner); fallback to level <= 2 users
 * - SubTask ? subTask.createdById / parent task owner / manager; fallback to level <= 2 users
 */
async function _getAdminUserIds() {
  const admins = await db.User.findAll({
    include: [{ model: db.RoleDefinition, as: 'role', attributes: ['accessLevel'], where: { accessLevel: { [Op.lte]: 2 } } }],
    attributes: ['id'],
  });
  return admins.map(u => u.id);
}

async function _resolveManagerIds(entityType, entityId, requestingUserId) {
  if (entityType === 'Docket') {
    const docket = await db.Docket.findByPk(entityId, {
      attributes: ['id', 'createdById'],
    });
    if (!docket) notFound('Docket');
    if (docket.createdById && docket.createdById !== requestingUserId) {
      return [docket.createdById];
    }
    return _getAdminUserIds();
  }

  if (entityType === 'Task') {
    const task = await db.Task.findByPk(entityId, {
      attributes: ['id', 'managerId', 'createdById'],
    });
    if (!task) notFound('Task');
    if (task.createdById && task.createdById !== requestingUserId) {
      return [task.createdById];
    }
    return _getAdminUserIds();
  }

  if (entityType === 'SubTask') {
    const subTask = await db.SubTask.findByPk(entityId, {
      attributes: ['id', 'taskId', 'createdById'],
      include: [{ model: db.Task, as: 'task', attributes: ['managerId', 'createdById'] }],
    });
    if (!subTask) notFound('SubTask');
    const targets = [subTask.createdById, subTask.task?.createdById, subTask.task?.managerId]
      .filter(id => id && id !== requestingUserId);
    return targets.length ? [...new Set(targets)] : _getAdminUserIds();
  }

  return [];
}

async function _buildEntityOwnerLookup(requests) {
  const docketIds = new Set();
  const taskIds = new Set();
  const subTaskIds = new Set();

  for (const r of requests) {
    const type = String(r.entityType || '').toUpperCase();
    if (type === 'DOCKET' && r.entityId) docketIds.add(r.entityId);
    else if (type === 'TASK' && r.entityId) taskIds.add(r.entityId);
    else if (type === 'SUBTASK' && r.entityId) subTaskIds.add(r.entityId);
  }

  const [dockets, tasks, subTasks] = await Promise.all([
    docketIds.size
      ? db.Docket.findAll({ where: { id: { [Op.in]: Array.from(docketIds) } }, attributes: ['id', 'createdById'] })
      : [],
    taskIds.size
      ? db.Task.findAll({ where: { id: { [Op.in]: Array.from(taskIds) } }, attributes: ['id', 'createdById', 'managerId'] })
      : [],
    subTaskIds.size
      ? db.SubTask.findAll({
          where: { id: { [Op.in]: Array.from(subTaskIds) } },
          attributes: ['id', 'createdById', 'taskId'],
          include: [{ model: db.Task, as: 'task', attributes: ['id', 'createdById', 'managerId'] }],
        })
      : [],
  ]);

  return {
    dockets: new Map(dockets.map(d => [d.id, d])),
    tasks: new Map(tasks.map(t => [t.id, t])),
    subTasks: new Map(subTasks.map(st => [st.id, st])),
  };
}

function _canReviewDateChangeRequest(dcr, requestingUser, lookup) {
  if (!dcr || !requestingUser) return false;
  if (requestingUser.roleLevel <= 2) return true;
  if (dcr.requestedById === requestingUser.id) return false;

  const type = String(dcr.entityType || '').toUpperCase();
  if (type === 'DOCKET') {
    const docket = lookup.dockets.get(dcr.entityId);
    return Boolean(docket && docket.createdById === requestingUser.id);
  }
  if (type === 'TASK') {
    const task = lookup.tasks.get(dcr.entityId);
    return Boolean(task && task.createdById === requestingUser.id);
  }
  if (type === 'SUBTASK') {
    const subTask = lookup.subTasks.get(dcr.entityId);
    if (!subTask) return false;
    return Boolean(
      subTask.createdById === requestingUser.id ||
      subTask.task?.createdById === requestingUser.id ||
      subTask.task?.managerId === requestingUser.id
    );
  }
  return false;
}

/**
 * Snapshot the current dates from the entity.
 * Returns { currentStartDate, currentEndDate }
 */
async function _resolveEntityName(entityType, entityId) {
  try {
    if (entityType === 'Task') {
      const t = await db.Task.findByPk(entityId, { attributes: ['title'] });
      return t?.title || null;
    }
    if (entityType === 'SubTask') {
      const st = await db.SubTask.findByPk(entityId, { attributes: ['title'] });
      return st?.title || null;
    }
    if (entityType === 'Docket') {
      const d = await db.Docket.findByPk(entityId, { attributes: ['title'] });
      return d?.title || null;
    }
  } catch (_) {}
  return null;
}

async function _snapshotCurrentDates(entityType, entityId) {
  if (entityType === 'Docket') {
    const d = await db.Docket.findByPk(entityId, { attributes: ['startDate', 'endDate'] });
    if (!d) notFound('Docket');
    return { currentStartDate: d.startDate, currentEndDate: d.endDate };
  }
  if (entityType === 'Task') {
    const t = await db.Task.findOne({ where: { id: entityId, deletedAt: null }, attributes: ['startDate', 'dueDate'] });
    if (!t) notFound('Task');
    return { currentStartDate: t.startDate, currentEndDate: t.dueDate };
  }
  if (entityType === 'SubTask') {
    const s = await db.SubTask.findOne({ where: { id: entityId }, attributes: ['startDate', 'dueDate'] });
    if (!s) notFound('SubTask');
    return { currentStartDate: s.startDate, currentEndDate: s.dueDate };
  }
  notFound('Unknown entity type');
}

/**
 * Apply approved dates back to the entity.
 */
async function _applyDates(entityType, entityId, { startDate, endDate }) {
  if (entityType === 'Docket') {
    const updates = {};
    if (startDate !== undefined) updates.startDate = startDate;
    if (endDate   !== undefined) updates.endDate   = endDate;
    await db.Docket.update(updates, { where: { id: entityId } });
  } else if (entityType === 'Task') {
    const updates = {};
    if (startDate !== undefined) updates.startDate = startDate;
    if (endDate   !== undefined) updates.dueDate   = endDate;
    await db.Task.update(updates, { where: { id: entityId, deletedAt: null } });
  } else if (entityType === 'SubTask') {
    const updates = {};
    if (startDate !== undefined) updates.startDate = startDate;
    if (endDate   !== undefined) updates.dueDate   = endDate;
    await db.SubTask.update(updates, { where: { id: entityId } });
  }
}

async function _notify(userIds, payload) {
  if (!userIds?.length) return;
  const unique = [...new Set(userIds.filter(Boolean))];
  try {
    await db.Notification.bulkCreate(
      unique.map(userId => ({ userId, ...payload })),
      { ignoreDuplicates: true }
    );
  } catch { /* non-fatal */ }
}

const DCR_INCLUDE = [
  { model: db.User, as: 'requestedBy', attributes: ['id', 'firstName', 'lastName', 'email'] },
  { model: db.User, as: 'reviewedBy',  attributes: ['id', 'firstName', 'lastName'] },
];

// --- Service Functions --------------------------------------------------------

/**
 * Create a pending date-change request.
 * Called by existing services when the requesting user has roleLevel > 2. (BOSS=1 and ADMIN=2 apply immediately; MANAGER=3+ go through approval.)
 */
async function requestDateChange({ requestingUser, entityType, entityId, requestedStartDate, requestedEndDate, req }) {
  if (!['Docket', 'Task', 'SubTask'].includes(entityType)) {
    badReq('Invalid entityType — must be Docket, Task, or SubTask');
  }
  if (requestedStartDate === undefined && requestedEndDate === undefined) {
    badReq('At least one of requestedStartDate or requestedEndDate must be provided');
  }

  // Only one pending request per entity at a time
  const existing = await db.DateChangeRequest.findOne({
    where: { entityType, entityId, status: DATE_CHANGE_STATUS.PENDING },
  });
  if (existing) {
    conflict('There is already a pending date-change request for this entity. Wait for it to be reviewed before submitting a new one.');
  }

  const { currentStartDate, currentEndDate } = await _snapshotCurrentDates(entityType, entityId);

  const request = await db.DateChangeRequest.create({
    entityType,
    entityId,
    requestedById: requestingUser.id,
    requestedStartDate: requestedStartDate ?? null,
    requestedEndDate:   requestedEndDate   ?? null,
    currentStartDate,
    currentEndDate,
    status: DATE_CHANGE_STATUS.PENDING,
  });

  const managerIds = await _resolveManagerIds(entityType, entityId, requestingUser.id);
  await _notify(managerIds, {
    type:       'DATE_CHANGE_REQUESTED',
    title:      'Date Change Request',
    message:    `${requestingUser.firstName} ${requestingUser.lastName} has requested a date change on ${entityType} — please review.`,
    entityType: 'DateChangeRequest',
    entityId:   request.id,
  });

  const entityTitle = await _resolveEntityName(entityType, entityId);
  const targetLabel = entityTitle ? `"${entityTitle}"` : entityType;

  await writeAuditLog({
    performedBy: requestingUser,
    action:      AUDIT_ACTION.DATE_CHANGE_REQUESTED,
    category:    AUDIT_CATEGORY.TASK,
    entity:      entityType,
    entityId,
    entityName:  entityTitle || entityType,
    description: `${requestingUser.firstName} ${requestingUser.lastName} requested date change on ${entityType} ${targetLabel}` +
                 (requestedStartDate ? ` — startDate: ${requestedStartDate}` : '') +
                 (requestedEndDate   ? ` — endDate: ${requestedEndDate}` : ''),
    newValues: { requestedStartDate, requestedEndDate },
    req,
  });

  return db.DateChangeRequest.findByPk(request.id, { include: DCR_INCLUDE });
}

/**
 * Manager approves a pending request ? dates are applied immediately.
 */
async function approveDateChange({ requestingUser, requestId, comment, req }) {
  const dcr = await db.DateChangeRequest.findByPk(requestId);
  if (!dcr) notFound('Date-change request');

  if (requestingUser.roleLevel > 2) {
    const lookup = await _buildEntityOwnerLookup([dcr]);
    if (!_canReviewDateChangeRequest(dcr, requestingUser, lookup)) {
      forbidden('Only the owner of this item or Boss/Admin (level ≤ 2) can approve date-change requests');
    }
  }

  if (dcr.status !== DATE_CHANGE_STATUS.PENDING) {
    conflict(`This request has already been ${dcr.status.toLowerCase()}`);
  }

  // Apply the dates to the entity
  await _applyDates(dcr.entityType, dcr.entityId, {
    startDate: dcr.requestedStartDate,
    endDate:   dcr.requestedEndDate,
  });

  await dcr.update({
    status:       DATE_CHANGE_STATUS.APPROVED,
    reviewedById: requestingUser.id,
    reviewComment: comment || null,
    reviewedAt:   new Date(),
  });

  await _notify([dcr.requestedById], {
    type:       'DATE_CHANGE_APPROVED',
    title:      'Date Change Approved',
    message:    `Your date-change request on ${dcr.entityType} has been approved.`,
    entityType: 'DateChangeRequest',
    entityId:   dcr.id,
  });

  const entityTitle = await _resolveEntityName(dcr.entityType, dcr.entityId);
  const targetLabel = entityTitle ? `"${entityTitle}"` : dcr.entityType;

  await writeAuditLog({
    performedBy: requestingUser,
    action:      AUDIT_ACTION.DATE_CHANGE_APPROVED,
    category:    AUDIT_CATEGORY.TASK,
    entity:      dcr.entityType,
    entityId:    dcr.entityId,
    entityName:  entityTitle || dcr.entityType,
    description: `Manager approved date-change request for ${dcr.entityType} ${targetLabel}`,
    newValues:   { requestedStartDate: dcr.requestedStartDate, requestedEndDate: dcr.requestedEndDate, comment },
    req,
  });

  return db.DateChangeRequest.findByPk(requestId, { include: DCR_INCLUDE });
}

/**
 * Manager rejects a pending request ? no date changes applied.
 */
async function rejectDateChange({ requestingUser, requestId, comment, req }) {
  const dcr = await db.DateChangeRequest.findByPk(requestId);
  if (!dcr) notFound('Date-change request');

  if (requestingUser.roleLevel > 2) {
    const lookup = await _buildEntityOwnerLookup([dcr]);
    if (!_canReviewDateChangeRequest(dcr, requestingUser, lookup)) {
      forbidden('Only the owner of this item or Boss/Admin (level ≤ 2) can reject date-change requests');
    }
  }

  if (dcr.status !== DATE_CHANGE_STATUS.PENDING) {
    conflict(`This request has already been ${dcr.status.toLowerCase()}`);
  }

  await dcr.update({
    status:        DATE_CHANGE_STATUS.REJECTED,
    reviewedById:  requestingUser.id,
    reviewComment: comment || null,
    reviewedAt:    new Date(),
  });

  await _notify([dcr.requestedById], {
    type:       'DATE_CHANGE_REJECTED',
    title:      'Date Change Rejected',
    message:    `Your date-change request on ${dcr.entityType} was rejected${comment ? `: "${comment}"` : '.'}`,
    entityType: 'DateChangeRequest',
    entityId:   dcr.id,
  });

  const entityTitle = await _resolveEntityName(dcr.entityType, dcr.entityId);
  const targetLabel = entityTitle ? `"${entityTitle}"` : dcr.entityType;

  await writeAuditLog({
    performedBy: requestingUser,
    action:      AUDIT_ACTION.DATE_CHANGE_REJECTED,
    category:    AUDIT_CATEGORY.TASK,
    entity:      dcr.entityType,
    entityId:    dcr.entityId,
    entityName:  entityTitle || dcr.entityType,
    description: `Manager rejected date-change request for ${dcr.entityType} ${targetLabel}` +
                 (comment ? `: "${comment}"` : ''),
    req,
  });

  return db.DateChangeRequest.findByPk(requestId, { include: DCR_INCLUDE });
}

/**
 * List date-change requests.
 * Level <= 2 (Boss, Admin) see all; other users see only requests for entities they own.
 */
async function getDateChangeRequests({ requestingUser, entityType, entityId, status }) {
  const where = {};
  if (entityType) where.entityType = entityType;
  if (entityId)   where.entityId   = entityId;
  if (status)     where.status     = status;

  const requests = await db.DateChangeRequest.findAll({
    where,
    include: DCR_INCLUDE,
    order: [['created_at', 'DESC']],
  });

  if (requestingUser.roleLevel <= 2 || requests.length === 0) {
    return requests;
  }

  const lookup = await _buildEntityOwnerLookup(requests);
  return requests.filter(dcr => _canReviewDateChangeRequest(dcr, requestingUser, lookup));
}

module.exports = {
  requestDateChange,
  approveDateChange,
  rejectDateChange,
  getDateChangeRequests,
};
