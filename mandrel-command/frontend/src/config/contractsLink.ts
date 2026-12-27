/**
 * The Command frontend's link to the shared-contracts workspace package (W3.1 P1 skeleton).
 *
 * `assertContractsLinked()` is called once at startup (index.tsx, before the app renders). It logs nothing and renders
 * nothing: it exists so a broken workspace link or a stale contracts build fails the boot
 * loudly instead of surfacing later, when a real rule moves into the package.
 */
import { CONTRACTS_VERSION } from '@mandrel/contracts';

/** What the contracts package's identifier must look like (named, not buried in the check). */
export const CONTRACTS_VERSION_PATTERN = /^mandrel-contracts\/\d+$/;

export function assertContractsLinked(version: string = CONTRACTS_VERSION): string {
  if (!CONTRACTS_VERSION_PATTERN.test(version)) {
    throw new Error(
      `@mandrel/contracts is not linked correctly: CONTRACTS_VERSION is ${JSON.stringify(version)}, ` +
        `expected /${CONTRACTS_VERSION_PATTERN.source}/ (is packages/contracts built? npm run build -w @mandrel/contracts)`,
    );
  }
  return version;
}
