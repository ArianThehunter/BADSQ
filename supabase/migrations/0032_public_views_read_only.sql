-- 0032: make the participant-facing item views read-only.
--
-- public_items is SECURITY DEFINER on purpose (it hides the answer key), and it
-- is simple enough for Postgres to treat as auto-updatable. Supabase's default
-- privileges grant INSERT/UPDATE/DELETE on new views to anon and authenticated.
-- Together those let any caller write to `items` THROUGH the view with the
-- owner's rights, bypassing RLS. Every legitimate caller only reads these
-- views; item authoring goes through save_item_version().
--
-- REVOKE ALL then GRANT SELECT, rather than revoking named privileges, so no
-- write privilege can be missed. A future DROP + CREATE of either view gets the
-- default grants back: repeat these lines there. verify_security.sql PART 16.7
-- fails if that is forgotten.
revoke all on public_items, public_item_options from anon, authenticated;
grant select on public_items, public_item_options to anon, authenticated;
