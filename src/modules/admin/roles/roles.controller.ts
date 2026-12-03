import type { RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import { auditContext } from '../../../middleware/audit.js';
import { rolesService } from './roles.service.js';
import type {
  CreateRoleBody,
  DuplicateRoleBody,
  ListRolesQuery,
  PatchRoleBody,
  ReplacePermissionsBody,
  RoleUsersQuery,
} from './roles.schema.js';

const roleId = (params: unknown) => (params as { roleId: string }).roleId;

export const rolesController = {
  permissionCatalogue: (async (_req, res) => {
    res.json(await rolesService.permissionCatalogue());
  }) satisfies RequestHandler,

  list: (async (req, res) => {
    res.json(await rolesService.listRoles(req.query as unknown as ListRolesQuery, req.originalUrl));
  }) satisfies RequestHandler,

  create: (async (req, res) => {
    const role = await rolesService.createRole(req.body as CreateRoleBody, auditContext(req));
    res.status(201).json(role);
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(await rolesService.getRole(roleId(req.params)));
  }) satisfies RequestHandler,

  update: (async (req, res) => {
    res.json(
      await rolesService.updateRole(
        roleId(req.params),
        req.body as PatchRoleBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  remove: (async (req, res) => {
    await rolesService.deleteRole(roleId(req.params), auditContext(req));
    res.status(204).end();
  }) satisfies RequestHandler,

  replacePermissions: (async (req, res) => {
    res.json(
      await rolesService.replacePermissions(
        requireUser(req),
        roleId(req.params),
        req.body as ReplacePermissionsBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  duplicate: (async (req, res) => {
    const role = await rolesService.duplicateRole(
      requireUser(req),
      roleId(req.params),
      req.body as DuplicateRoleBody,
      auditContext(req),
    );
    res.status(201).json(role);
  }) satisfies RequestHandler,

  users: (async (req, res) => {
    res.json(
      await rolesService.listRoleUsers(
        roleId(req.params),
        req.query as unknown as RoleUsersQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,
};
