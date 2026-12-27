/**
 * The decision status lists as they appear in the OpenAPI schemas. The values are written
 * out here on purpose: the test must fail if the shared declaration in @mandrel/contracts
 * moves, not follow it.
 */
import { decisionSchemas } from '../config/openapi/schemas/decisions';

const STATUSES = ['active', 'deprecated', 'superseded', 'under_review'];
const OUTCOMES = ['unknown', 'successful', 'failed', 'mixed', 'too_early'];

type Prop = { enum?: string[]; default?: string };
const schemas = decisionSchemas as unknown as Record<string, any>;
const entityProps = (): Record<string, Prop> =>
  schemas.DecisionEntity.allOf.find((part: any) => part.properties).properties;

describe('decision statuses in the OpenAPI schemas', () => {
  it('the DecisionStatus component is the four statuses in order', () => {
    expect(schemas.DecisionStatus.enum).toEqual(STATUSES);
  });

  it('DecisionEntity.status is the four statuses in order', () => {
    expect(entityProps().status.enum).toEqual(STATUSES);
  });

  it('CreateDecisionRequest.status is the four statuses in order and still defaults to active', () => {
    expect(schemas.CreateDecisionRequest.properties.status.enum).toEqual(STATUSES);
    expect(schemas.CreateDecisionRequest.properties.status.default).toBe('active');
  });

  it('UpdateDecisionRequest.status is the four statuses in order', () => {
    expect(schemas.UpdateDecisionRequest.properties.status.enum).toEqual(STATUSES);
  });

  it('DecisionEntity.outcomeStatus is the five outcomes in order', () => {
    expect(entityProps().outcomeStatus.enum).toEqual(OUTCOMES);
  });

  it('UpdateDecisionRequest.outcomeStatus is the five outcomes in order', () => {
    expect(schemas.UpdateDecisionRequest.properties.outcomeStatus.enum).toEqual(OUTCOMES);
  });
});
