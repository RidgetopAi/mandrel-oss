/**
 * Command accepts every canonical task type, `review` included. The canonical list is
 * written literally here on purpose — Command does not import it from the MCP server, so
 * this is the pin that notices any one Command copy drifting.
 */
import type { Request, Response } from 'express';
import { validateBody } from '../middleware/validation';
import { TaskTypeSchema } from '../validation/schemas';
import { taskSchemas } from '../config/openapi/schemas/tasks';
import { TASK_TYPES } from '@mandrel/contracts';

const CANONICAL = ['feature', 'bug', 'refactor', 'test', 'review', 'docs', 'devops', 'general'];
const asSet = (xs: readonly string[]) => [...new Set(xs)].sort();

const PROJECT_ID = '6a1cf00d-0278-4c44-9e01-9e56a374c48c';

function drive(schemaName: 'CreateTask' | 'UpdateTask', body: unknown) {
  const res = { statusCode: 0 } as any;
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (p: unknown) => { res.payload = p; return res; };
  const next = jest.fn();
  validateBody(schemaName)({ body } as Request, res as Response, next);
  return { res, next };
}

const createBody = (type: string) => ({
  title: 'A review task', priority: 'medium', project_id: PROJECT_ID, type,
});

describe('task routes validation — type', () => {
  it.each([['UpdateTask', (t: string) => ({ type: t })], ['CreateTask', createBody]] as const)(
    '%s: review and feature reach next(); nonsense is a 400',
    (name, mk) => {
      for (const ok of ['review', 'feature']) {
        const { res, next } = drive(name, mk(ok));
        expect(res.statusCode).toBe(0);
        expect(next).toHaveBeenCalledTimes(1);
      }
      const bad = drive(name, mk('nonsense'));
      expect(bad.res.statusCode).toBe(400);
      expect(bad.next).not.toHaveBeenCalled();
    },
  );
});

describe('task type — canonical eight in every backend copy', () => {
  const typeEnum = (schema: any) => schema.properties.type.enum as string[];
  const entity = (taskSchemas as any).TaskEntity.allOf[1];

  it('TaskTypeSchema', () => {
    expect(asSet(TaskTypeSchema.options)).toEqual(asSet(CANONICAL));
  });
  it('TaskTypeSchema is built from the @mandrel/contracts tuple', () => {
    expect(TASK_TYPES).toBeDefined();
    expect([...TaskTypeSchema.options]).toEqual([...TASK_TYPES]);
  });
  it('OpenAPI TaskEntity / CreateTaskRequest / UpdateTaskRequest', () => {
    expect(asSet(typeEnum(entity))).toEqual(asSet(CANONICAL));
    expect(asSet(typeEnum((taskSchemas as any).CreateTaskRequest))).toEqual(asSet(CANONICAL));
    expect(asSet(typeEnum((taskSchemas as any).UpdateTaskRequest))).toEqual(asSet(CANONICAL));
  });
});
