# Changelog

## Unreleased

### Removed

- The manual `/api/v2/sessions` write endpoints (`start`, `:id/end`, `:id/activities`, `:id/files`, `:id/sync-files`, `:id/productivity`) and the Command backend's `PUT /api/sessions/:id` and `POST /api/sessions/assign` were removed. Sessions are created automatically when a client connects or first writes. The read endpoints (`GET /api/v2/sessions/*`) are unchanged.
