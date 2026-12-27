/**
 * The two ops the Command backend's feedback and pin routes delegate to (`mandrel_feedback`,
 * `branch_pin`): their registry entries and input schemas as one unit, so the registry and the
 * schema table each take one line for both.
 */
import { FEEDBACK_OPS, feedbackSchemas } from './feedbackOps.js';
import { BRANCH_PIN_OPS, branchPinSchemas } from './branchPinOps.js';

export const SIDE_DOOR_OPS = [...FEEDBACK_OPS, ...BRANCH_PIN_OPS];
export const sideDoorSchemas = { ...feedbackSchemas, ...branchPinSchemas };
