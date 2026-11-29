'use strict';

const path = require('path');
const { Sequelize } = require('sequelize');
const { v4: uuidv4 } = require('uuid');
const db = require('../models');
const logger = require('../utils/logger');

const SYSTEM_ROLES = [
  { name: 'EMPLOYEE',   displayName: 'Employee',    accessLevel: 5, color: '#6B7280', isSystem: true, description: 'Regular team member' },
  { name: 'LEADER',     displayName: 'Team Leader', accessLevel: 4, color: '#3B82F6', isSystem: true, description: 'Leads a small team' },
  { name: 'SUPERVISOR', displayName: 'Supervisor',  accessLevel: 3, color: '#8B5CF6', isSystem: true, description: 'Oversees team leads' },
  { name: 'MANAGER',    displayName: 'Manager',     accessLevel: 2, color: '#F59E0B', isSystem: true, description: 'Manages supervisors' },
  { name: 'BOSS',       displayName: 'Boss',        accessLevel: 1, color: '#EF4444', isSystem: true, description: 'Top-level executive' },
];

function getDbErrorCode(err) {
  return err?.original?.code || err?.parent?.code || err?.code;
}

/**
 * Connects without selecting a database and creates DB_NAME if it does not exist.
 * Matches step 1-2 of scripts/setup-aws-db.js for remote API execution (e.g. GoDaddy).
 */
async function ensureDatabaseExists() {
  const env = process.env.NODE_ENV || 'development';
  const cfg = require(path.join(__dirname, '../config/sequelize.js'))[env];
  const dbName = cfg.database || process.env.DB_NAME;

  if (!dbName) {
    throw new Error('DB_NAME is not configured');
  }

  const safeDbName = String(dbName).replace(/`/g, '``');
  const rootSeq = new Sequelize(null, cfg.username, cfg.password, {
    host: cfg.host,
    port: cfg.port,
    dialect: cfg.dialect,
    logging: false,
    dialectOptions: cfg.dialectOptions,
  });

  try {
    await rootSeq.authenticate();
    try {
      await rootSeq.query(
        `CREATE DATABASE IF NOT EXISTS \`${safeDbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`
      );
      logger.info(`[Setup] Database '${dbName}' verified/created`);
      return { databaseEnsured: true, dbCreationWarning: null };
    } catch (err) {
      const code = getDbErrorCode(err);
      // Shared hosts like GoDaddy cPanel often pre-create the DB and restrict CREATE DATABASE
      if (code === 'ER_DBACCESS_DENIED_ERROR' || code === 'ER_ACCESS_DENIED_ERROR') {
        logger.warn(`[Setup] Skipping CREATE DATABASE (insufficient privilege): ${err.message}`);
        return {
          databaseEnsured: false,
          dbCreationWarning: 'CREATE DATABASE skipped due to DB user permissions; attempting direct connection to existing database',
        };
      }
      throw err;
    }
  } finally {
    await rootSeq.close().catch(() => {});
  }
}

async function getSetupStatus() {
  try {
    await db.sequelize.authenticate();
  } catch (err) {
    if (getDbErrorCode(err) === 'ER_BAD_DB_ERROR') {
      return {
        dbConnected: false,
        databaseExists: false,
        database: db.sequelize.config.database,
        tablesCount: 0,
        rolesCount: 0,
        usersCount: 0,
        needsDatabaseCreation: true,
        needsSync: true,
        needsSeed: true,
      };
    }
    throw err;
  }

  const tables = await db.sequelize.getQueryInterface().showAllTables();
  let rolesCount = 0;
  let usersCount = 0;

  try {
    rolesCount = await db.RoleDefinition.count();
  } catch (_) {
    rolesCount = 0;
  }

  try {
    usersCount = await db.User.count();
  } catch (_) {
    usersCount = 0;
  }

  return {
    dbConnected: true,
    databaseExists: true,
    database: db.sequelize.config.database,
    tablesCount: Array.isArray(tables) ? tables.length : 0,
    rolesCount,
    usersCount,
    needsDatabaseCreation: false,
    needsSync: !tables || tables.length === 0,
    needsSeed: rolesCount < SYSTEM_ROLES.length || usersCount === 0,
  };
}

/**
 * Safely syncs all Sequelize models (creates missing tables / alters columns without dropping data)
 * and seeds default system roles + initial Boss user if users table is empty.
 */
async function syncAndSeedDatabase({ alter = true, seedUsers = true, createDb = false } = {}) {
  let dbInit = {};
  if (createDb) {
    dbInit = await ensureDatabaseExists();
  }

  await db.sequelize.authenticate();
  logger.info('[Setup] Database connection verified');

  let syncMode = alter ? 'alter' : 'create-missing';
  let syncWarning = null;

  try {
    await db.sequelize.sync({ force: false, alter: Boolean(alter) });
  } catch (err) {
    // Fallback if MySQL hits ER_TOO_MANY_KEYS (64 index limit) on alter
    if (alter && (err?.parent?.code === 'ER_TOO_MANY_KEYS' || err?.original?.code === 'ER_TOO_MANY_KEYS')) {
      logger.warn('[Setup] alter sync hit ER_TOO_MANY_KEYS, falling back to safe sync({ force: false })');
      syncWarning = 'alter skipped on existing tables due to MySQL 64-key limit; missing tables created safely';
      syncMode = 'create-missing-fallback';
      await db.sequelize.sync({ force: false });
    } else {
      throw err;
    }
  }

  const tables = await db.sequelize.getQueryInterface().showAllTables();

  // 1. Seed roles idempotently
  const roles = {};
  let rolesCreated = 0;
  for (const r of SYSTEM_ROLES) {
    const [role, created] = await db.RoleDefinition.findOrCreate({
      where: { name: r.name },
      defaults: { id: uuidv4(), ...r },
    });
    roles[r.name] = role;
    if (created) rolesCreated++;
  }

  // 2. Seed initial Boss user only if no users exist yet
  const existingUsers = await db.User.count();
  let bossCreated = false;
  let seededEmail = null;

  if (seedUsers && existingUsers === 0) {
    const bossEmail = process.env.SEED_BOSS_EMAIL || 'valaaryan22@gmail.com';
    const bossPassword = process.env.SEED_BOSS_PASSWORD || 'Aryan22@';

    await db.User.create({
      id: uuidv4(),
      email: bossEmail,
      password: bossPassword,
      firstName: 'Aryan',
      lastName: 'vala',
      roleId: roles['BOSS'].id,
      isActive: true,
      isEmailVerified: true,
      department: 'Executive',
      jobTitle: 'Chief Executive Officer',
      phone: '+91-9800000001',
    });

    bossCreated = true;
    seededEmail = bossEmail;
    logger.info(`[Setup] Seeded initial BOSS user: ${bossEmail}`);
  }

  return {
    dbConnected: true,
    database: db.sequelize.config.database,
    ...dbInit,
    syncMode,
    syncWarning,
    tablesCount: Array.isArray(tables) ? tables.length : 0,
    rolesTotal: Object.keys(roles).length,
    rolesCreated,
    existingUsers,
    bossCreated,
    ...(seededEmail ? { seededBossEmail: seededEmail } : {}),
  };
}

/**
 * Full AWS/remote DB setup equivalent to scripts/setup-aws-db.js:
 * creates DB if missing, syncs all Sequelize models, and seeds default roles (+ initial Boss user).
 */
async function runAwsDbSetup({ alter = true, seedUsers = true } = {}) {
  return syncAndSeedDatabase({ alter, seedUsers, createDb: true });
}

module.exports = {
  ensureDatabaseExists,
  getSetupStatus,
  syncAndSeedDatabase,
  runAwsDbSetup,
};
