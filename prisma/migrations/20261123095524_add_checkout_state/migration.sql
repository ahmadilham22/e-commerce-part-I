-- CreateEnum
CREATE TYPE "CheckoutState" AS ENUM ('CREATING', 'READY', 'REJECTED', 'UNKNOWN');

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "checkout_state" "CheckoutState";
