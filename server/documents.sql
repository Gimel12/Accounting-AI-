CREATE TABLE document_folders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  parent_id INTEGER,
  name TEXT NOT NULL,
  folder_key TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(business_id, id),
  FOREIGN KEY(business_id, parent_id) REFERENCES document_folders(business_id, id)
);
CREATE UNIQUE INDEX document_folder_names ON document_folders(business_id, ifnull(parent_id, 0), name COLLATE NOCASE);
ALTER TABLE statements ADD COLUMN folder_id INTEGER REFERENCES document_folders(id);
ALTER TABLE statements ADD COLUMN display_name TEXT;
CREATE INDEX statements_folder ON statements(business_id, folder_id);
CREATE TABLE supporting_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  folder_id INTEGER,
  filename TEXT NOT NULL,
  display_name TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  content_key TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY(business_id, folder_id) REFERENCES document_folders(business_id, id)
);
CREATE INDEX supporting_files_folder ON supporting_files(business_id,folder_id);
-- Metadata listings and individual download reads never have to load the whole blob.
CREATE TABLE supporting_file_chunks (
  file_id INTEGER NOT NULL REFERENCES supporting_files(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY(file_id, sequence)
) WITHOUT ROWID;
