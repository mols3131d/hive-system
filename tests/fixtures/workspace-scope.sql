INSERT INTO areas (id, slug, name, revision) VALUES ('{area}', 'fixture', 'Fixture', '{revision}');
INSERT INTO projects (id, name, status, revision) VALUES ('{project}', 'Fixture', 'active', '{revision}');
CALL DOLT_COMMIT('-am', 'Seed fixture', '--author', 'Synthetic <fixture@example.invalid>');
