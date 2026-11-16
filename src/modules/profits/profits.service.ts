import { UserService } from "../users/user.service";
import Profit, { Profit as ProfitDoc } from "./profits.model";
import { VfdProvider } from "../../shared/providers/vfd.provider";
import { NotFoundError, APIError } from "../../exceptions";
import { TransferRequest } from "../../shared/providers/vfd.provider";
import { sha512 } from "js-sha512";
import { TransferService } from "../transfers/transfer.service";

export class ProfitService {
  private static vfd = new VfdProvider();

  /**
   * Record a new realized profit
   */
  /**
   * How long a sweep may hold its claim before another sweeper may take over.
   * Long enough to cover a slow VFD call, short enough that a crashed sweep
   * is retried promptly by the worker.
   */
  private static readonly SWEEP_CLAIM_TIMEOUT_MS = 5 * 60 * 1000;

  /**
   * The name a fee carries on the customer's statement, by what they were
   * doing when it was charged.
   */
  static customerFacingFeeLabel(
    source: "transaction" | "savings" | "loan" | "bill-payment" | "escrow" | "marketplace"
  ): string {
    switch (source) {
      case "transaction": return "Transfer fee";
      case "bill-payment": return "Bill payment fee";
      case "savings": return "Savings fee";
      case "loan": return "Loan fee";
      case "escrow": return "Escrow fee";
      case "marketplace": return "Marketplace fee";
      default: return "Service fee";
    }
  }

  async recordRealizedProfit(params: {
    reference: string;
    userId: string;
    source: "transaction" | "savings" | "loan" | "bill-payment" | "escrow" | "marketplace";
    amount: number;
    percentage?: number;
    description?: string;
  }): Promise<ProfitDoc> {
    const user = await UserService.getUser(params.userId);
    if (!user || Array.isArray(user) || !user._id) {
      throw new NotFoundError("User not found");
    }

    // Try to find existing profit by reference (avoid duplicates)
    let profit = await Profit.findOne({ reference: params.reference });
    if (!profit) {
      profit = new Profit({
        ...params,
        type: "unrealized",
        isRealized: false,
      });
      await profit.save();
    }

    if (params.amount <= 0) {
      profit.type = "realized";
      profit.isRealized = true;
      profit.realizedAt = new Date();
      profit.sweepStartedAt = null;
      return await profit.save();
    }

    // Already collected - never charge the customer a second time.
    if (profit.isRealized) {
      return profit;
    }

    // ── Claim this profit before touching the customer's money ─────────────
    //
    // Two different things sweep fees: the request that earned the fee (which
    // collects it right away, off the response path) and the
    // profit-realization worker (which exists to retry the ones that failed).
    // A sweep takes a few seconds, so if the worker happens to wake during
    // that window it sees a profit still marked unrealized, sweeps it too,
    // and the customer is debited TWICE for one transfer. That is exactly
    // what happened in production: two fee records about 30s apart, from one
    // transfer with one HTTP request.
    //
    // findOneAndUpdate is atomic, so only one caller can move the claim from
    // "free" to "held" - the loser returns without transferring anything. A
    // claim older than the timeout is treated as free again, so a sweep that
    // dies mid-flight (process restart, crash) cannot strand the fee forever.
    const claimTimeoutAt = new Date(Date.now() - ProfitService.SWEEP_CLAIM_TIMEOUT_MS);
    const claimed = await Profit.findOneAndUpdate(
      {
        _id: profit._id,
        isRealized: false,
        $or: [
          { sweepStartedAt: null },
          { sweepStartedAt: { $exists: false } },
          { sweepStartedAt: { $lt: claimTimeoutAt } },
        ],
      },
      { $set: { sweepStartedAt: new Date() } },
      { new: true }
    );

    if (!claimed) {
      // Someone else is already collecting this fee, or already has.
      return (await Profit.findById(profit._id)) || profit;
    }
    profit = claimed;

    // Fetch both account infos concurrently for speed
    const [primeRes, userRes] = await Promise.all([
      ProfitService.vfd.getPrimeAccountInfo(),
      ProfitService.vfd.getAccountInfo(user.user_metadata.accountNo),
    ]);

    const primeInfo = primeRes?.data;
    const userAcc = userRes?.data;

    if (!primeInfo?.accountNo || !userAcc?.accountNo) {
      throw new Error("Could not fetch valid account information for transfer");
    }

    // What the CUSTOMER sees on their statement for this deduction.
    //
    // This used to read "<source> Profit" - literally the word "profit" - on
    // the user's own transaction history, which is both confusing and the
    // company's business rather than theirs. It is a service fee from where
    // they are standing, so name it as one.
    const remark = ProfitService.customerFacingFeeLabel(params.source);
    let transferResult;

    try {
      transferResult = await TransferService.initiateTransfer({
        fromAccount: userAcc.accountNo,
        userId: params.userId,
        toAccount: primeInfo.accountNo,
        amount: params.amount,
        beneficiaryName: primeInfo.client,
        transferType: "intra",
        bankCode: "999999",
        remark,
        walletBalance: String(userAcc.accountBalance)
      }, "fee");

      const transferRequest: TransferRequest = {
        uniqueSenderAccountId: userAcc.accountId,
        fromAccount: userAcc.accountNo,
        fromClientId: userAcc.clientId,
        fromClient: userAcc.client,
        fromSavingsId: userAcc.accountId,
        toClientId: primeInfo.clientId,
        toClient: primeInfo.client,
        toSavingsId: primeInfo.accountId,
        toSession: primeInfo.accountId,
        toAccount: primeInfo.accountNo,
        toBank: "999999",
        amount: params.amount,
        signature: sha512.hex(`${userAcc.accountNo}${primeInfo.accountNo}`),
        remark,
        transferType: "intra",
        reference: transferResult.reference,
      } as any;

      const providerResponse = await ProfitService.vfd.transfer(transferRequest);

      if (providerResponse?.status === "00") {
        await TransferService.completeTransfer(transferResult.reference);
        profit.type = "realized";
        profit.isRealized = true;
        profit.realizedAt = new Date();
        profit.sweepStartedAt = null;
      } else {
        await TransferService.failTransfer(transferResult.reference);
        // Release the claim so the worker can retry this one later.
        profit.sweepStartedAt = null;
        console.warn(
          `Profit realization failed for reference ${params.reference}:`,
          providerResponse?.message || "Unknown error"
        );
      }
    } catch (err: any) {
      if (transferResult) {
        await TransferService.failTransfer(transferResult.reference);
      }
      // Release the claim so this is retried rather than stranded.
      profit.sweepStartedAt = null;
      console.error(
        `Error realizing profit for ${params.reference}:`,
        err.response?.data?.message || err.message
      );
    }

    return await profit.save();
  }


  /**
   * Record a new unrealized or realized profit
   */


  async recordProfit(params: {
    reference: string;
    userId: string;
    source: "transaction" | "savings" | "loan" | "bill-payment" | "escrow" | "marketplace";
    amount: number;
    percentage?: number;
    type: "realized" | "unrealized";
    description?: string;
  }): Promise<ProfitDoc> {
    const user = await UserService.getUser(params.userId);
    if (!user || Array.isArray(user) || !user._id) throw new NotFoundError("User not found");

    const profit = new Profit({
      ...params,
      isRealized: params.type === "realized"
    });
    return await profit.save();
  }

  /**
   * Convert unrealized profit to realized
   */
  async markAsRealized(reference: string): Promise<ProfitDoc | null> {
    const profit = await Profit.findOne({ reference });
    if (!profit) return null;

    if (profit.isRealized) return profit;

    profit.isRealized = true;
    profit.type = "realized";
    profit.realizedAt = new Date();

    await profit.save();
    return profit;
  }

  /**
   * Fetch a profit by reference
   */
  async getProfitByReference(reference: string) {
    return await Profit.findOne({ reference });
  }

  /**
   * Fetch profits by type (paginated)
   */
  async getProfitByType(
    type?: "realized" | "unrealized",
    source?: "transaction" | "bill-payment" | "loan" | "savings" | "escrow",
    page = 1,
    limit = 10
  ) {
    const skip = (page - 1) * limit;
    let query: any = {};

    if (type) query.type = type;
    if (source) query.source = source;

    const [data, total] = await Promise.all([
      Profit.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit),
      Profit.countDocuments(query),
    ]);
    return {
      data,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Fetch all profits for a user (paginated)
   */
  async getUserProfits(
    userId: string,
    type?: "realized" | "unrealized",
    source?: "transaction" | "bill-payment" | "loan" | "savings" | "escrow",
    page = 1,
    limit = 10
  ) {
    const skip = (page - 1) * limit;
    const query: any = { userId };
    if (type) query.type = type;
    if (source) query.source = source;

    const [data, total] = await Promise.all([
      Profit.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit),
      Profit.countDocuments(query),
    ]);

    return {
      data,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get total profits (optionally filtered)
   */
  async getTotalProfits(filter?: {
    source?: "transaction" | "bill-payment" | "loan" | "savings" | "escrow";
    userId?: string;
    type?: "realized" | "unrealized";
  }) {
    const query: any = {};
    if (filter?.source) query.source = filter.source;
    if (filter?.userId) query.userId = filter.userId;
    if (filter?.type) query.type = filter.type;

    const result = await Profit.aggregate([
      { $match: query },
      { $group: { _id: null, total: { $sum: "$amount" } } },
    ]);

    return {
      total: result[0]?.total || 0,
    };
  }

  /**
   * Delete a profit
   */
  async deleteProfit(reference: string) {
    const result = await Profit.deleteOne({ reference });
    return result;
  }
}

export const profitService = new ProfitService();
