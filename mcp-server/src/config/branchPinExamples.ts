/**
 * `mandrel_examples` entries of `branch_pin`. Spread into the navigation handler's table; their own
 * module so that file does not grow.
 */
export const BRANCH_PIN_EXAMPLES: Record<string, Array<{ title: string; example: string }>> = {
    'branch_pin': [
      {
        title: 'Pin a branch so it is listed first for you, at any age',
        example: `branch_pin({ spineId: "3f2b8c1a-...", projectId: "my-project" })
// -> { outcome: "pinned", spineId: "3f2b8c1a-...", pinned: true }
// idempotent; past the per-project cap -> outcome "limit" (nothing written)`
      },
      {
        title: 'Unpin it again — the same op, pinned:false',
        example: `branch_pin({ spineId: "3f2b8c1a-...", projectId: "my-project", pinned: false })
// -> { outcome: "unpinned", pinned: false }  (outcome "absent" when there was no pin)`
      }
    ]
};
