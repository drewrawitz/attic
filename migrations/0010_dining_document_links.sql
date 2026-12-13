-- Keep the table name in inventory and work_log. Renaming the old table would
-- rewrite those views to read the copy instead.
CREATE TABLE saved_document_links AS SELECT document_id, entity_type, entity_id FROM document_links;
DROP TABLE document_links;

CREATE TABLE document_links (
  document_id  TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  entity_type  TEXT NOT NULL CHECK (entity_type IN
                 ('work', 'item', 'vendor', 'property', 'space', 'project', 'dish', 'order', 'visit')),
  entity_id    TEXT NOT NULL,
  PRIMARY KEY (document_id, entity_type, entity_id)
);
INSERT INTO document_links (document_id, entity_type, entity_id)
  SELECT document_id, entity_type, entity_id FROM saved_document_links;
CREATE INDEX document_links_entity ON document_links (entity_type, entity_id);
DROP TABLE saved_document_links;
