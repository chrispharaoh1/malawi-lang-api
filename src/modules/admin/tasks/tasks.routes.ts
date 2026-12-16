import { Router } from 'express';
import { requireAnyPermission, requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { requestIdParams } from '../requests/requests.schema.js';
import { adminTasksController as c } from './tasks.controller.js';
import {
  addTaskBody,
  assignTaskBody,
  cancelTaskBody,
  generateTasksBody,
  listTasksQuery,
  patchTaskBody,
  reassignTaskBody,
  taskIdParams,
  taskStatusBody,
} from './tasks.schema.js';

/**
 * API_Endpoints.md "Tasks and assignment" (Phase 1) and POST /requests/{id}/generate-tasks.
 * Mounted under /admin, after authenticate and requireStaff.
 * TODO(phase-2): GET /tasks/board, POST /tasks/bulk-assign,
 * GET /tasks/{taskId}/suggested-linguists.
 */
export const adminTasksRouter = Router();

adminTasksRouter.post(
  '/requests/:requestId/generate-tasks',
  requirePermission('tasks:create'),
  validate({ params: requestIdParams, body: generateTasksBody }),
  c.generate,
);
adminTasksRouter.post(
  '/requests/:requestId/tasks',
  requirePermission('tasks:create'),
  validate({ params: requestIdParams, body: addTaskBody }),
  c.add,
);
adminTasksRouter.get(
  '/tasks',
  requirePermission('tasks:view'),
  validate({ query: listTasksQuery }),
  c.list,
);
adminTasksRouter.get(
  '/tasks/:taskId',
  requirePermission('tasks:view'),
  validate({ params: taskIdParams }),
  c.get,
);
// The submitted work, read only, for reviewers (Prompt B5); scopes checked in the service.
adminTasksRouter.get(
  '/tasks/:taskId/work',
  requireAnyPermission('tasks:view', 'quality:review'),
  validate({ params: taskIdParams }),
  c.work,
);
adminTasksRouter.patch(
  '/tasks/:taskId',
  requirePermission('tasks:edit'),
  validate({ params: taskIdParams, body: patchTaskBody }),
  c.update,
);
adminTasksRouter.post(
  '/tasks/:taskId/assign',
  requirePermission('tasks:assign'),
  validate({ params: taskIdParams, body: assignTaskBody }),
  c.assign,
);
adminTasksRouter.post(
  '/tasks/:taskId/reassign',
  requirePermission('tasks:assign'),
  validate({ params: taskIdParams, body: reassignTaskBody }),
  c.reassign,
);
// tasks:edit; quality:review for approved or returned on a submitted task; or tasks:work for
// the staff member completing a staff step assigned to them (checked in the service).
adminTasksRouter.post(
  '/tasks/:taskId/status',
  requireAnyPermission('tasks:edit', 'quality:review', 'tasks:work'),
  validate({ params: taskIdParams, body: taskStatusBody }),
  c.changeStatus,
);
adminTasksRouter.delete(
  '/tasks/:taskId',
  requirePermission('tasks:edit'),
  validate({ params: taskIdParams, body: cancelTaskBody }),
  c.cancel,
);
