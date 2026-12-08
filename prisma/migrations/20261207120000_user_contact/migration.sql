-- CreateTable
CREATE TABLE "userContact" (
    "userId" TEXT NOT NULL,
    "phoneNumber" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "userContact_pkey" PRIMARY KEY ("userId")
);

-- AddForeignKey
ALTER TABLE "userContact" ADD CONSTRAINT "userContact_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Hand-written: E.164 only (a plus, a country code, up to 15 digits), the same
-- rule the API checks (PHONE_NUMBER_PATTERN in src/dashboard/phone-number.ts).
ALTER TABLE "userContact" ADD CONSTRAINT "userContact_phoneNumber_e164" CHECK ("phoneNumber" ~ '^\+[1-9][0-9]{7,14}$');
