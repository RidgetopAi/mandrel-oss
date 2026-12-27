/**
 * Output shape of the three task-attachment ops: `ok` always; the record under `attachment`;
 * `bytes` (base64) on a read; a typed `code` + `message` on a refusal (`ok:false`).
 */
import { z } from 'zod';

export const attachmentShape = z
  .object({
    ok: z.boolean(),
    action: z.string().optional(),
    attachment: z
      .object({ id: z.string(), taskId: z.string(), kind: z.string(), mime: z.string(), byteSize: z.number() })
      .passthrough()
      .optional(),
    bytes: z.string().optional(),
    code: z.string().optional(),
    message: z.string().optional(),
  })
  .passthrough();
