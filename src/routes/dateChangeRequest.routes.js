'use strict';

const express = require('express');
const router  = express.Router();
const ctrl    = require('../controllers/dateChangeRequest.controller');
const { authenticate }   = require('../middlewares/auth.middleware');

router.use(authenticate);

// GET  /date-change-requests?entityType=Task&entityId=...&status=PENDING
// Level <= 2 see all; other users see only requests for entities they own.
router.get('/', ctrl.getDateChangeRequests);

// POST /date-change-requests/:id/approve  (Level <= 2 or entity owner — enforced in service)
router.post('/:id/approve', ctrl.approveDateChange);

// POST /date-change-requests/:id/reject   (Level <= 2 or entity owner — enforced in service)
router.post('/:id/reject',  ctrl.rejectDateChange);

module.exports = router;
