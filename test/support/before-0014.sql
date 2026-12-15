-- Fictional rows through 0013. The Item and the keyed inspection correction,
-- including their snapshots and retry fingerprint, came from the tools at 7cc8a0b.
INSERT INTO properties (id, name, tenure, address, start_on, end_on, data, created_at, updated_at) VALUES
  ('old', 'Hill House', 'own', NULL, NULL, '2024', '{}', '2026-12-14T23:26:05.774Z', '2026-12-14T23:26:05.774Z'),
  ('new', 'River House', 'own', NULL, NULL, NULL, '{}', '2026-12-14T23:26:05.774Z', '2026-12-14T23:26:05.774Z');
INSERT INTO family_members (id, name, aliases, is_user, data, created_at, updated_at) VALUES
  ('lee', 'Lee', '[]', 1, '{}', '2026-12-14T23:26:05.774Z', '2026-12-14T23:26:05.774Z'),
  ('sam', 'Sam', '[]', NULL, '{}', '2026-12-14T23:26:05.774Z', '2026-12-14T23:26:05.774Z');
INSERT INTO items (id, property_id, space_id, scope, category_id, name, acquired_on, price_cents, vendor_id, status, status_on, proceeds_cents, data, created_at, updated_at) VALUES
  ('other', 'old', NULL, 'belonging', 'other', 'Blue wagon', NULL, NULL, NULL, 'active', NULL, NULL, '{}', '2026-12-14T23:26:05.774Z', '2026-12-14T23:26:05.774Z'),
  ('canoe', 'old', NULL, 'belonging', 'other', 'Canoe', NULL, NULL, NULL, 'active', NULL, NULL, '{}', '2026-12-14T23:26:05.774Z', '2026-12-14T23:26:05.774Z'),
  ('id-0001', 'old', NULL, 'belonging', 'vehicles', 'Blue wagon', '2021', 1200000, NULL, 'active', NULL, NULL, '{"year":2021,"trim":"LX","parts":{"tires":{"name":"Trail","part_number":"T-17"}}}', '2026-12-14T23:26:05.791Z', '2026-12-14T23:26:05.791Z');
INSERT INTO item_owners (item_id, family_member_id) VALUES
  ('id-0001', 'lee'),
  ('id-0001', 'sam');
INSERT INTO work (id, property_id, project_id, kind, title, description, date, cost_cents, diy, vendor_id, schedule_id, data, created_at, updated_at) VALUES
  ('check', NULL, NULL, 'inspection', 'Safety check', NULL, '2025-10-14', 4500, 0, NULL, NULL, '{"odometer":23500,"odometer_unit":"mi"}', '2026-12-14T23:26:05.794Z', '2026-12-14T23:26:05.804Z'),
  ('trail', NULL, NULL, 'maintenance', 'Mounted Trail T-17', NULL, '2022-06', 60000, 0, NULL, NULL, '{"odometer_miles":8000}', '2026-12-14T23:26:05.794Z', '2026-12-14T23:26:05.794Z'),
  ('shared', NULL, NULL, 'maintenance', 'Washed both cars', NULL, '2025-11', 4000, 0, NULL, NULL, '{}', '2026-12-14T23:26:05.794Z', '2026-12-14T23:26:05.794Z');
INSERT INTO work_items (work_id, item_id) VALUES
  ('check', 'id-0001'),
  ('trail', 'id-0001'),
  ('shared', 'id-0001'),
  ('shared', 'other');
INSERT INTO documents (id, property_id, status, kind, title, doc_date, total_cents, vendor_id, source, r2_key, mime_type, size_bytes, sha256, text, data, received_at, updated_at) VALUES
  ('invoice', NULL, 'filed', 'receipt', 'Safety invoice', '2025-10-14', 4500, NULL, NULL, 'invoice', 'application/pdf', 14, '600463a11d42a55588c45197eae14368335632bf8390673cd14fe898c3c37884', NULL, '{}', '2026-12-14T23:26:05.805Z', '2026-12-14T23:26:05.805Z'),
  ('slip', NULL, 'filed', 'receipt', 'Safety payment', '2025-10-14', 4500, NULL, NULL, 'slip', 'application/pdf', 14, 'c358fec2bb2d350e1113fa3eecafa77e993b0db2090247709733d20ee5fbf6cb', NULL, '{}', '2026-12-14T23:26:05.805Z', '2026-12-14T23:26:05.805Z');
INSERT INTO document_links (document_id, entity_type, entity_id) VALUES
  ('invoice', 'item', 'id-0001'),
  ('invoice', 'work', 'check'),
  ('slip', 'work', 'check');
INSERT INTO changes (id, tool, undoes, created_at, idempotency_key, request_hash, save_result) VALUES
  ('id-0002', 'save_item', NULL, '2026-12-14T23:26:05.791Z', NULL, NULL, NULL),
  ('id-0003', 'log_work', NULL, '2026-12-14T23:26:05.803Z', 'correct-reading', 'zmsw5QLeNPOPhf3yCmCBokIm0raB393Z+fhQ8TTAlnQ=', '{"created":[],"updated":[{"type":"work","id":"check","name":"Safety check"}],"work_id":"check"}');
INSERT INTO change_records (change_id, entity_type, entity_id, before, after) VALUES
  ('id-0002', 'item', 'id-0001', NULL, '{"id":"id-0001","property_id":"old","space_id":null,"scope":"belonging","category_id":"vehicles","name":"Blue wagon","acquired_on":"2021","price_cents":1200000,"vendor_id":null,"status":"active","status_on":null,"proceeds_cents":null,"data":{"year":2021,"trim":"LX","parts":{"tires":{"name":"Trail","part_number":"T-17"}}},"created_at":"2026-12-14T23:26:05.791Z","updated_at":"2026-12-14T23:26:05.791Z","extra_categories":[],"owners":["lee","sam"]}'),
  ('id-0003', 'work', 'check', '{"id":"check","property_id":null,"project_id":null,"kind":"inspection","title":"Safety check","description":null,"date":"2025-10-14","cost_cents":4500,"diy":0,"vendor_id":null,"schedule_id":null,"data":{"odometer":23400,"odometer_unit":"mi"},"created_at":"2026-12-14T23:26:05.794Z","updated_at":"2026-12-14T23:26:05.794Z","items":["id-0001"],"spaces":[]}', '{"id":"check","property_id":null,"project_id":null,"kind":"inspection","title":"Safety check","description":null,"date":"2025-10-14","cost_cents":4500,"diy":0,"vendor_id":null,"schedule_id":null,"data":{"odometer":23500,"odometer_unit":"mi"},"created_at":"2026-12-14T23:26:05.794Z","updated_at":"2026-12-14T23:26:05.804Z","items":["id-0001"],"spaces":[]}');
