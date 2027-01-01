import type { z } from 'zod';
import type {
  adminAuditResponseSchema,
  auditLogDtoSchema,
  authResponseSchema,
  authUserSchema,
  createDisputeRequestSchema,
  createMarketRequestSchema,
  disputeDtoSchema,
  leaderboardEntryDtoSchema,
  leaderboardResponseSchema,
  ledgerEntryDtoSchema,
  ledgerResponseSchema,
  loginRequestSchema,
  marketDetailSchema,
  marketLedgerAuditSchema,
  marketListQuerySchema,
  marketSummarySchema,
  meResponseSchema,
  orderBookLevelSchema,
  orderBookSchema,
  orderDtoSchema,
  orderQuerySchema,
  placeOrderRequestSchema,
  placeOrderResponseSchema,
  portfolioResponseSchema,
  positionDtoSchema,
  priceHistoryPointSchema,
  proposeResolutionRequestSchema,
  publicUserSchema,
  registerRequestSchema,
  resolveMarketRequestSchema,
  sandboxLoginRequestSchema,
  systemInvariantsSchema,
  tradeDtoSchema,
  updateUserRoleRequestSchema,
  wsClientMessageSchema,
  wsServerMessageSchema,
  wsTicketResponseSchema,
} from './schemas.js';

export type AuthUser = z.infer<typeof authUserSchema>;
export type PublicUser = z.infer<typeof publicUserSchema>;
export type RegisterRequest = z.infer<typeof registerRequestSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type SandboxLoginRequest = z.infer<typeof sandboxLoginRequestSchema>;
export type AuthResponse = z.infer<typeof authResponseSchema>;
export type MeResponse = z.infer<typeof meResponseSchema>;
export type WsTicketResponse = z.infer<typeof wsTicketResponseSchema>;

export type CreateMarketRequest = z.infer<typeof createMarketRequestSchema>;
export type MarketListQuery = z.infer<typeof marketListQuerySchema>;
export type OrderBookLevel = z.infer<typeof orderBookLevelSchema>;
export type OrderBook = z.infer<typeof orderBookSchema>;
export type PriceHistoryPoint = z.infer<typeof priceHistoryPointSchema>;
export type MarketSummary = z.infer<typeof marketSummarySchema>;
export type MarketDetail = z.infer<typeof marketDetailSchema>;
export type MarketLedgerAudit = z.infer<typeof marketLedgerAuditSchema>;

export type PlaceOrderRequest = z.infer<typeof placeOrderRequestSchema>;
export type OrderQuery = z.infer<typeof orderQuerySchema>;
export type OrderDto = z.infer<typeof orderDtoSchema>;
export type TradeDto = z.infer<typeof tradeDtoSchema>;
export type PlaceOrderResponse = z.infer<typeof placeOrderResponseSchema>;

export type ProposeResolutionRequest = z.infer<typeof proposeResolutionRequestSchema>;
export type CreateDisputeRequest = z.infer<typeof createDisputeRequestSchema>;
export type ResolveMarketRequest = z.infer<typeof resolveMarketRequestSchema>;
export type DisputeDto = z.infer<typeof disputeDtoSchema>;

export type PositionDto = z.infer<typeof positionDtoSchema>;
export type PortfolioResponse = z.infer<typeof portfolioResponseSchema>;
export type LedgerEntryDto = z.infer<typeof ledgerEntryDtoSchema>;
export type LedgerResponse = z.infer<typeof ledgerResponseSchema>;
export type LeaderboardEntryDto = z.infer<typeof leaderboardEntryDtoSchema>;
export type LeaderboardResponse = z.infer<typeof leaderboardResponseSchema>;

export type UpdateUserRoleRequest = z.infer<typeof updateUserRoleRequestSchema>;
export type AuditLogDto = z.infer<typeof auditLogDtoSchema>;
export type SystemInvariants = z.infer<typeof systemInvariantsSchema>;
export type AdminAuditResponse = z.infer<typeof adminAuditResponseSchema>;

export type WsClientMessage = z.infer<typeof wsClientMessageSchema>;
export type WsServerMessage = z.infer<typeof wsServerMessageSchema>;
