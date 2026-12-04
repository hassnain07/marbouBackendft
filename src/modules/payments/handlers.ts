import { E } from '../../shared/errors';
import type { PrismaClient } from '@prisma/client';

type TxClient = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];

interface PurposeHandler {
  onApproved: (paymentId: string, tx: TxClient) => Promise<void>;
}

export const PURPOSE_HANDLERS: Record<string, PurposeHandler> = {
  SUBSCRIPTION: {
    onApproved: async () => { throw E.rule('ENGINE_DISABLED'); },
  },
  CREDITS: {
    onApproved: async () => { throw E.rule('ENGINE_DISABLED'); },
  },
  PROMOTION: {
    onApproved: async () => { throw E.rule('ENGINE_DISABLED'); },
  },
  TEST: {
    onApproved: async () => { /* no-op */ },
  },
};
