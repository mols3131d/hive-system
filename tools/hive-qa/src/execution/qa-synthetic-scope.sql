INSERT INTO areas (id, slug, name, revision)
VALUES ('{other_area}', 'other', 'Other fixture Area', '{other_revision}');
INSERT INTO issues (id, number, area_id, title, type, status, acceptance_criteria, revision, created_at, updated_at)
VALUES ('{issue}', 1, '{area}', 'QA sample issue', 'task', 'todo', 'Synthetic acceptance', '{issue_revision}', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6));
INSERT INTO project_issues VALUES ('{project}', '{issue}');
UPDATE workspace_counters SET next_value = 2 WHERE name = 'issue_number';
INSERT INTO artifacts (id, kind, title, body, author_ref, revision, created_at, substantive_updated_at)
VALUES ('{artifact}', 'report', 'QA sample artifact', 'Synthetic fixture report', 'qa-fixture', '{artifact_revision}', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6));
INSERT INTO artifact_areas VALUES ('{artifact}', '{area}');
CALL DOLT_COMMIT('-am', 'Seed QA issue and artifact', '--author', 'Synthetic <fixture@example.invalid>');
