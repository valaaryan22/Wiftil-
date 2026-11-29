'use strict';

const express = require('express');
const router = express.Router();
const setupService = require('../services/setup.service');
const { successResponse } = require('../utils/response');

function parseBool(value, defaultValue) {
  if (value === undefined || value === null || value === '') return defaultValue;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  return defaultValue;
}

function getSetupOptions(req, defaultCreateDb = false) {
  return {
    alter: parseBool(req.body?.alter ?? req.query?.alter, true),
    force: parseBool(req.body?.force ?? req.query?.force, false),
    seedUsers: parseBool(req.body?.seedUsers ?? req.query?.seedUsers, true),
    createDb: parseBool(req.body?.createDb ?? req.query?.createDb, defaultCreateDb),
  };
}

// GET /api/v1/setup/status
router.get('/status', async (req, res, next) => {
  try {
    const status = await setupService.getSetupStatus();
    return successResponse(res, { message: 'Database setup status fetched', data: status });
  } catch (err) {
    next(err);
  }
});

async function handleSync(req, res, next) {
  try {
    const opts = getSetupOptions(req, false);
    const result = await setupService.syncAndSeedDatabase(opts);
    return successResponse(res, {
      message: 'Database synced and seeded successfully',
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

async function handleAwsDbSetup(req, res, next) {
  try {
    const { alter, force, seedUsers } = getSetupOptions(req, true);
    const result = await setupService.runAwsDbSetup({ alter, force, seedUsers });
    return successResponse(res, {
      message: 'Database created/verified, synced, and seeded successfully',
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

async function handleClearData(req, res, next) {
  try {
    const reseed = parseBool(req.body?.reseed ?? req.query?.reseed, false);
    const seedUsers = parseBool(req.body?.seedUsers ?? req.query?.seedUsers, true);
    const result = await setupService.clearAllDatabaseData({ reseed, seedUsers });
    return successResponse(res, {
      message: reseed
        ? 'All database data cleared and re-seeded successfully'
        : 'All database data cleared successfully',
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

// GET & POST /api/v1/setup/sync
router.get('/sync', handleSync);
router.post('/sync', handleSync);

// GET & POST /api/v1/setup/aws-db (API equivalent of scripts/setup-aws-db.js)
router.get('/aws-db', handleAwsDbSetup);
router.post('/aws-db', handleAwsDbSetup);

// DELETE & POST /api/v1/setup/clear-data (wipe all rows while keeping schema)
router.delete('/clear-data', handleClearData);
router.post('/clear-data', handleClearData);

module.exports = router;
