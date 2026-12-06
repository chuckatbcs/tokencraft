ALTER TABLE gateway_chat_session_routes ADD COLUMN successful_request_id text;

-- Older workers may update a route without its receipt pointer. Readers require
-- the pointed-to request to have the route's exact completion time.
INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema)
VALUES (190, 189);
