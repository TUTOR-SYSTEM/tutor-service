-- Report F-30: notification list filters by recipient and sorts by created_at; the sender index
-- serves the "sent with no recipient" visibility branch.
CREATE INDEX "notifications_user_id_created_at_idx" ON "notifications" ("user_id", "created_at" DESC);
CREATE INDEX "notifications_sender_id_idx" ON "notifications" ("sender_id");
