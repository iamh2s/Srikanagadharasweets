ALTER TABLE "CustomerEnquiry" ADD COLUMN "source" VARCHAR(16) NOT NULL DEFAULT 'contact';
ALTER TABLE "CustomerEnquiry" ADD CONSTRAINT "CustomerEnquiry_valid_source" CHECK ("source" IN ('contact', 'admin'));
