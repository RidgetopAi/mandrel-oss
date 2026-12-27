/**
 * feedbackRepo — the SQL home of the write `mandrel_feedback` makes: one `feedback` row.
 * Statement text and parameter order are those of the Command backend's POST /api/feedback, which
 * this op replaced.
 *
 * `q` is REQUIRED (no default); this module reads no env.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

export interface InsertFeedbackValues {
  userId: string;
  username: string | null;
  type: string;
  severity: string;
  message: string;
  page: string | null;
}

export interface FeedbackRecord {
  id: string;
  username: string | null;
  type: string;
  severity: string;
  message: string;
  page: string | null;
  created_at: Date;
}

/** Insert one feedback row owned by `userId`; resolves the stored record. */
export async function insertFeedback(q: Queryable, v: InsertFeedbackValues): Promise<FeedbackRecord> {
  const inserted = await q.query(
    `INSERT INTO feedback (user_id, username, type, severity, message, page)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, username, type, severity, message, page, created_at`,
    [v.userId, v.username, v.type, v.severity, v.message, v.page]
  );
  return inserted.rows[0];
}
