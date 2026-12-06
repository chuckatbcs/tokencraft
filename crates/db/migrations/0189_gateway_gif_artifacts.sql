-- Admit verified animated GIF artifacts without scanning existing media.
ALTER TABLE public.gateway_artifacts
    DROP CONSTRAINT gateway_artifacts_media_size_check,
    ADD CONSTRAINT gateway_artifacts_media_size_check CHECK (
        (content_type IN ('image/png', 'image/svg+xml', 'image/jpeg', 'image/webp', 'image/gif') AND byte_length BETWEEN 1 AND 2097152)
        OR (content_type IN ('audio/wav', 'video/mp4', 'model/gltf-binary') AND byte_length BETWEEN 1 AND 8388608)
    ) NOT VALID;

INSERT INTO public.gateway_schema_compatibility (migration_version, oldest_gateway_schema) VALUES (189, 188);
