/*
  Warnings:

  - A unique constraint covering the columns `[checkout_key]` on the table `orders` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "checkout_key" VARCHAR(100),
ADD COLUMN     "snap_redirect_url" TEXT,
ADD COLUMN     "snap_token" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "orders_checkout_key_key" ON "orders"("checkout_key");
