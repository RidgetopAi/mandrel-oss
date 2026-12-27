/**
 * `mandrel_examples` entries of the context archive ops (delete, restore, bulk delete). Spread into the
 * navigation handler's table; their own module so that file does not grow.
 */
export const CONTEXT_ARCHIVE_EXAMPLES: Record<string, Array<{ title: string; example: string }>> = {
  'context_delete': [
    {
      title: 'Soft-delete (archive) a context by short id',
      example: `context_delete({
  contextId: "a1b2c3d4"
})`
    }
  ],
  'context_restore': [
    {
      title: 'Restore a previously archived context',
      example: `context_restore({
  contextId: "a1b2c3d4"
})`
    },
    {
      title: 'See archived contexts first, then restore',
      example: `context_search({ query: "old note", includeArchived: true })
context_restore({ contextId: "a1b2c3d4" })`
    }
  ],
  'context_bulk_delete': [
    {
      title: 'Archive several contexts of one project in one call',
      example: `context_bulk_delete({
  contextIds: ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"],
  projectId: "mobile-app"
})`
    }
  ],
};
