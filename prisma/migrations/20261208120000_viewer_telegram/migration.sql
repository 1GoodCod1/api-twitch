-- Telegram зрителя, привязанный командой !тг в чате канала
ALTER TABLE "ChannelViewer" ADD COLUMN "telegram" TEXT;
ALTER TABLE "ChannelViewer" ADD COLUMN "telegramAt" TIMESTAMP(3);
