ALTER TABLE gateway_inference_batches
    ADD COLUMN kind text NOT NULL DEFAULT 'connector',
    ADD COLUMN custom_ids text[],
    ADD CONSTRAINT gateway_inference_batch_kind_metadata CHECK (
        (kind = 'connector' AND custom_ids IS NULL) OR
        (kind = 'chat' AND custom_ids IS NOT NULL AND cardinality(custom_ids) = item_count
            AND array_position(custom_ids, NULL) IS NULL)
    );

CREATE INDEX gateway_chat_batches_project_created
    ON gateway_inference_batches (account_id, project_id, created_at DESC, id DESC)
    WHERE kind = 'chat';
