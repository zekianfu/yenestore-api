DROP INDEX "payments_reference_key";--> statement-breakpoint
CREATE UNIQUE INDEX "payments_reference_key" ON "payments" USING btree ("reference") WHERE "payments"."status" <> 'rejected';