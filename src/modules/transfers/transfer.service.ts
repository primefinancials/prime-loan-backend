/**
 * Transfer Application Service
 * Orchestrates transfer operations with ledger + idempotency
 */
import { LedgerService } from '../ledger/LedgerService';
import { DatabaseService } from '../../shared/db';
import { UuidService } from '../../shared/utils/uuid';
import { Transfer } from './transfer.model';
import { saveIdempotentResponse } from '../../shared/idempotency/middleware';
import User from '../users/user.model';
import { Transfer as ITransfer } from './transfer.interface';
import { sha512 } from 'js-sha512';
import { VfdProvider } from '../../shared/providers/vfd.provider';
import counterModel from '../users/counter.model';
import { NotificationService } from '../notifications/notification.service';
import pino from 'pino';

const logger = pino({ name: 'transfer-service' });

export interface InitiateTransferRequest {
  fromAccount: string;
  userId: string;
  toAccount: string;
  amount: number; // naira
  transferType: 'intra' | 'inter';
  bankCode?: string;
  remark?: string;
  beneficiaryName: string;
  /** The sending party's real name. Defaults to the fromAccount user's own
   *  profile name when omitted (resolved from `fromAccount` below), so most
   *  callers never need to pass this explicitly. */
  senderName?: string;
  walletBalance: string;
  meta?: object;
  naration?: string;
  idempotencyKey?: string;
  skipBalanceCheck?: boolean;
  skipDbRecord?: boolean;
}

export interface TransferResult {
  traceId: string;
  status: 'PENDING' | 'COMPLETED' | 'FAILED';
  transferId: string;
  reference: string;
}

export class TransferService {
  private static vfdProvider = new VfdProvider();
  /**
   * Map the internal movement type onto the coarser category a customer sees
   * in their own history. Anything not called out here is an ordinary
   * transfer as far as the user is concerned.
   */
  private static categoryForType(type: string): string {
    if (type === 'fee') return 'fee';
    if (type === 'bill-payment') return 'bill-payment';
    if (type.startsWith('savings')) return 'savings-withdrawal';
    if (type.startsWith('loan')) return 'loan';
    if (type.startsWith('escrow')) return 'escrow';
    return 'transfer';
  }

  /**
   * Initiate transfer (pending debit entry)
   */
  static async initiateTransfer(
    request: InitiateTransferRequest,
    type: "bill-payment" | "transfer" | "fee" | "savings-deposit" | "savings-withdrawal" | "loan-disbursement" | "loan-repayment" | "escrow-funding" | "escrow-payout" | "escrow-resolution" = "transfer"
  ): Promise<TransferResult> {
    const traceId = UuidService.generateTraceId();
    const reference = `TXN_${UuidService.generate().substring(0, 8).toUpperCase()}`;

    const session = await DatabaseService.startSession();

    logger.debug({ request }, 'In Initiate Transfer');

    try {
      return await DatabaseService.withTransaction(session, async () => {
        const user = await User.findOne({ "user_metadata.accountNo": request.fromAccount });
        if (!user && type == "transfer" && !request.skipDbRecord && !request.skipBalanceCheck) {
          logger.error({ fromAccount: request.fromAccount, type }, "User not found for transfer - check if this is the Prime account");
          throw new Error("User Not Found");
        }

        // Enforce Name Enquiry if transferring to an external bank
        if (request.transferType === 'inter') {
          if (!request.bankCode) throw new Error("Bank Code Required for Inter-bank transfer");

          // Optimization: VFD/Bank Enquiry Check
          // Ideally, we check a cache or re-verify. For now, we assume the frontend did it,
          try {
            const enquiry = await TransferService.vfdProvider.nameEnquiry(request.bankCode, request.toAccount);
            const data = enquiry?.data as any;
            const remoteName = data ? (data.accountName || data.name || data.client) : null;

            if (!remoteName && !request.beneficiaryName) {
              throw new Error("Invalid beneficiary account - unable to resolve name");
            }
          } catch (e) {
            console.error("Name Validity Check Error:", e);
            if (!request.beneficiaryName) {
              throw new Error("Beneficiary Account Validation Failed");
            } else {
              console.warn("VFD name enquiry failed or rejected, proceeding with provided beneficiaryName:", request.beneficiaryName);
            }
          }
        }

        if (!request.skipBalanceCheck && user && (Number(user.user_metadata?.wallet || 0) < request.amount)) {
          throw new Error("Insufficient wallet balance");
        }
        // Enforce Idempotency
        if (request.idempotencyKey) {
          const fullKey = `${type}:${request.idempotencyKey}`;
          const existing = await Transfer.findOne({ idempotencyKey: fullKey }).session(session);
          if (existing) {
            logger.info({ fullKey, reference: existing.reference }, 'Idempotent transfer collision handled');
            return {
              traceId: existing.traceId,
              status: existing.status as any,
              transferId: String(existing._id),
              reference: existing.reference
            };
          }
        }

        // Create transfer record
        let transferId = `test-${traceId}`;
        let referenceValue = reference;

        if (!request.skipDbRecord) {
          const [transfer] = await Transfer.create([{
            userId: request.userId,
            traceId,
            fromAccount: request.fromAccount,
            toAccount: request.toAccount,
            amount: request.amount,
            transferType: request.transferType,
            status: 'PENDING',
            beneficiaryName: request.beneficiaryName,
            senderName:
              request.senderName ||
              (user ? `${user.user_metadata?.first_name || ""} ${user.user_metadata?.surname || ""}`.trim() : "") ||
              undefined,
            reference,
            category: TransferService.categoryForType(type),
            idempotencyKey: request.idempotencyKey ? `${type}:${request.idempotencyKey}` : undefined,
            remark: request.remark,
            bankCode: request.bankCode,
            meta: request.meta,
            naration: request.naration
          }], { session });
          
          transferId = String(transfer._id);
          referenceValue = transfer.reference;

          if (user) {
            // Create debit ledger entry ONLY for basic transfers to avoid double-entry with domain services
            if (type === 'transfer' || type === 'fee') {
              await LedgerService.createEntry({
                traceId,
                userId: user._id as any,
                account: `user_wallet:${user._id}`,
                entryType: 'DEBIT',
                category: 'transfer',
                amount: request.amount,
                status: 'PENDING',
                idempotencyKey: request.idempotencyKey,
                meta: { transferId: transfer._id, toAccount: request.toAccount, subtype: type }
              }, session);
            }
          }
        }

        const result: TransferResult = {
          traceId,
          status: 'PENDING',
          transferId,
          reference: referenceValue
        };

        return result;
      });
    } finally {
      await session.endSession();
    }
  }

  /**
   * Mark transfer as completed (credit side + finalize)
   */
  static async completeTransfer(reference: string, type: "bill-payment" | "transfer" | "savings-deposit" | "savings-withdrawal" | "loan-disbursement" | "loan-repayment" | "escrow-funding" | "escrow-payout" | "escrow-resolution" | "escrow-refund" = "transfer"): Promise<TransferResult | null> {
    const session = await DatabaseService.startSession();

    console.log(" In Complete Transfer")

    // Filled in inside the transaction, dispatched once it has committed, so
    // a slow or unreachable mail server cannot hold the transaction open or
    // delay the caller's response.
    const deferred: { send?: () => void } = {};

    try {
      const result: TransferResult | null = await DatabaseService.withTransaction(session, async () => {
        const transfer = await Transfer.findOne({ reference }).session(session);
        if (!transfer) return null;

        // Update debit ledger entry
        const ledger = await LedgerService.getByTraceId(transfer.traceId);
        if (ledger[0]) {
          await LedgerService.updateStatus(ledger[0]._id as any, 'COMPLETED', session);
        }

        // 1. Update transfer status (we'll save it at the end after calculating wallet balance)
        transfer.status = 'COMPLETED';

        // 2. Resolve Users
        const [toUser, fromUser] = await Promise.all([
          User.findOne({ "user_metadata.accountNo": transfer.toAccount }).session(session),
          User.findOne({ "user_metadata.accountNo": transfer.fromAccount }).session(session)
        ]);

        // 3. Process Receiver (Intra-bank only)
        if (transfer.transferType === 'intra' && toUser) {
          if (type === 'transfer') {
            await LedgerService.createEntry({
              userId: toUser._id as any,
              traceId: transfer.traceId,
              account: `user_wallet:${toUser._id}`,
              entryType: 'CREDIT',
              category: 'transfer',
              amount: transfer.amount,
              status: 'COMPLETED',
              relatedTo: String(transfer._id),
              meta: { subtype: type }
            }, session);
          }

          // Sync Receiver Balance (Mandatory VFD call)
          try {
            const accountInfo = await TransferService.vfdProvider.getAccountInfo(transfer.toAccount);
            toUser.user_metadata.wallet = String(accountInfo?.data?.accountBalance || (Number(toUser.user_metadata.wallet || 0) + Number(transfer.amount)));
          } catch (err: any) {
            toUser.user_metadata.wallet = String(Number(toUser.user_metadata.wallet || 0) + Number(transfer.amount));
          }
          await toUser.save({ session });

          if (String(transfer.userId) === String(toUser._id)) {
             transfer.walletBalance = Number(toUser.user_metadata.wallet);
          }
        }

        // 4. Process Sender
        if (fromUser) {
          // Sync Sender Balance (Mandatory VFD call)
          try {
            // We only clear cache for the sender to ensure we see the debit
            await TransferService.vfdProvider.clearCache(transfer.fromAccount);
            const accountInfo = await TransferService.vfdProvider.getAccountInfo(transfer.fromAccount);
            if (accountInfo?.data?.accountBalance) {
              fromUser.user_metadata.wallet = String(accountInfo.data.accountBalance);
            }
          } catch (err: any) {
            logger.warn({ error: err.message }, 'Failed to sync sender balance from VFD');
          }
          await fromUser.save({ session });
          
          if (String(transfer.userId) === String(fromUser._id)) {
             transfer.walletBalance = Number(fromUser.user_metadata.wallet);
          }
        }

        // Save transfer with updated balance
        await transfer.save({ session });


        // 5. Notifications
        //
        // These used to be AWAITED, right here, inside the database
        // transaction. They are decorative - the catch below calls them
        // "non-fatal" - but awaiting them made them anything but: with the
        // mail transport unreachable, every transfer sat here for ~30s before
        // responding, holding a Mongo transaction open the whole time. That
        // was the entire reason transfers took ~34 seconds.
        //
        // Queue them to run after the transaction commits, and do not wait.
        const originatorName = fromUser ? `${fromUser.user_metadata.first_name || ""} ${fromUser.user_metadata.surname || ""}`.trim() : "Prime Loan";
        const notifyCreditTo = transfer.transferType === 'intra' ? toUser : null;
        const notifyDebitTo = type === "transfer" ? fromUser : null;
        const notifyAmount = transfer.amount;
        const notifyReference = transfer.reference;

        deferred.send = () => {
          if (notifyCreditTo) {
            NotificationService.sendCreditAlert(notifyCreditTo, notifyAmount, originatorName || "System", notifyReference)
              .catch((e: any) => logger.warn({ error: e?.message }, 'Credit alert failed (non-fatal)'));
          }
          if (notifyDebitTo) {
            NotificationService.sendDebitAlert(notifyDebitTo, notifyAmount)
              .catch((e: any) => logger.warn({ error: e?.message }, 'Debit alert failed (non-fatal)'));
          }
        };

        return {
          traceId: transfer.traceId,
          status: 'COMPLETED' as const,
          transferId: String(transfer._id),
          reference: transfer.reference
        };
      });

      // Fire and forget: these must never delay or fail a settled transfer.
      if (deferred.send) {
        try { deferred.send(); } catch { /* already logged per-send */ }
      }

      return result;
    } finally {
      await session.endSession();
    }
  }

  /**
   * Mark transfer as failed (credit side + finalize)
   */
  static async failTransfer(reference: string): Promise<TransferResult | null> {
    const session = await DatabaseService.startSession();

    console.log(" In Failed Transfer")

    try {
      return await DatabaseService.withTransaction(session, async () => {
        const transfer = await Transfer.findOne({ reference }).session(session);
        if (!transfer) return null;

        // Update debit ledger entry
        const ledger = await LedgerService.getByTraceId(transfer.traceId);
        if (ledger[0]) {
          await LedgerService.updateStatus(ledger[0]._id as any, 'FAILED', session);
        }

        transfer.status = 'FAILED';
        await transfer.save({ session });

        const result: TransferResult = {
          traceId: transfer.traceId,
          status: 'FAILED',
          transferId: String(transfer._id),
          reference: transfer.reference
        };

        const user = await User.findById(transfer.userId).session(session);

        if (user) {
          // Sync sender wallet balance with VFD source of truth
          try {
            const accountInfo = await TransferService.vfdProvider.getAccountInfo(transfer.fromAccount);
            if (accountInfo?.data?.accountBalance) {
              user.user_metadata.wallet = String(accountInfo.data.accountBalance);
            } else {
              user.user_metadata.wallet = String(Number(user.user_metadata.wallet || 0) + Number(transfer.amount));
            }
          } catch (err) {
            console.error("Failed to sync sender wallet balance from VFD:", err);
            user.user_metadata.wallet = String(Number(user.user_metadata.wallet || 0) + Number(transfer.amount));
          }
          await user.save({ session });
        }

        return result;
      });
    } finally {
      await session.endSession();
    }
  }

  /**
   * create user bonus
   */
  static async createUserBonus(userId: string, amount: number): Promise<void> {
    const session = await DatabaseService.startSession();

    try {
      await DatabaseService.withTransaction(session, async () => {


        if ((await counterModel.findOne({ name: 'signupBonus' }))?.count || 0 <= 100) {
          const user = await User.findById(userId).session(session);
          if (!user) throw new Error("User not found");

          const userAccountRes = await TransferService.vfdProvider.getAccountInfo(user.user_metadata.accountNo || "");
          if (!userAccountRes.data) throw new Error(`User account not found`);

          const userAccountData = userAccountRes.data;
          const userBalance = Number(userAccountData.accountBalance);

          // 3. Enquire prime account (admin)
          const adminAccountRes = await TransferService.vfdProvider.getPrimeAccountInfo();
          if (!adminAccountRes.data) throw new Error("Prime account not found");

          const adminAccountData = adminAccountRes.data;

          const res = await TransferService.initiateTransfer({
            fromAccount: adminAccountData.accountNo,
            toAccount: userAccountData.accountNo,
            beneficiaryName: userAccountData.client,
            amount,
            bankCode: "999999",
            transferType: "intra",
            userId: String(user._id),
            walletBalance: String(userBalance)
          });

          const transferBody = {
            fromAccount: adminAccountData.accountNo,
            uniqueSenderAccountId: "",
            fromClientId: adminAccountData.clientId,
            fromClient: adminAccountData.client,
            fromSavingsId: adminAccountData.accountId,
            toClientId: userAccountData.clientId,
            toClient: userAccountData.client,
            toSavingsId: userAccountData.accountId,
            toSession: userAccountData.accountId,
            toAccount: userAccountData.accountNo,
            toBank: "999999",
            signature: sha512.hex(
              `${adminAccountData.accountNo}${userAccountData.accountNo}`
            ),
            amount: amount,
            remark: "Signup Bonus",
            transferType: "intra" as "intra" | "inter",
            reference: res.reference,
          };

          const response = await TransferService.vfdProvider.transfer(transferBody);

          if (response.status === "00") {
            await TransferService.completeTransfer(res.reference, "transfer");
          }

          user.user_metadata.signupBonusReceived = true;
          await user.save({ session });

          await counterModel.findOneAndUpdate(
            { name: 'signupBonus' },
            { $inc: { count: 1 } },
            { session, new: true, upsert: true }
          );
        }

      });
    } finally {
      await session.endSession();
    }
  }

  /**
   * Transfer by id
  */
  static async transfer(transactionId: string): Promise<ITransfer | null> {
    if (!transactionId) return null;

    const transaction = await Transfer.findOne({ _id: transactionId });

    if (!transaction) return null;

    return transaction;
  }

  /**
   * Paginated transfers for a user
  */
  static async transfers(
    userId: string,
    page = 1,
    limit = 10
  ): Promise<{
    data: ITransfer[];
    total: number;
    page: number;
    pages: number;
  }> {
    const skip = (page - 1) * limit;

    const user = await User.findById(userId);

    const query = {
      $or: [
        { fromAccount: user?.user_metadata?.accountNo },
        { toAccount: user?.user_metadata?.accountNo }
      ]
    };

    const [transactions, total] = await Promise.all([
      Transfer.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Transfer.countDocuments(query)
    ]);

    return {
      data: transactions,
      total,
      page,
      pages: Math.ceil(total / limit)
    };
  }

  /**
   * Handle incoming wallet credit alerts (webhook style)
   */
  static async walletAlerts(body: {
    account_number: string;
    amount: number;
    originator_account_name: string;
    originator_account_number: string;
    originator_bank: string;
    originator_narration: string;
    reference: string;
    session_id: string;
  }) {

    console.log({ body });

    const user = await User.findOne({ "user_metadata.accountNo": body.account_number });
    if (!user) return null;

    // Intra-bank (Prime-to-Prime) credits are already fully accounted for by
    // the SENDER's own initiateTransfer -> completeTransfer flow (which credits
    // the receiver's ledger + syncs their wallet balance + sends the credit
    // alert - see completeTransfer's `transferType === 'intra'` branch). This
    // webhook only needs to handle genuinely EXTERNAL incoming credits, where
    // no local sender-side record can exist. Recording here too would: (a)
    // duplicate the transfer in the receiver's history (transfers() matches by
    // account number, so it would return both records for one real transfer),
    // and (b) store the sender's name in `beneficiaryName` - a field that
    // everywhere else means "the receiving party's name" - which is exactly
    // why a receiver's own receipt for money sent by another Prime user used
    // to show their OWN name in the "Sender" field.
    if (body.originator_bank === "999999") {
      logger.info({ account: body.account_number, reference: body.reference }, 'Intra wallet-alert skipped - already recorded by the sender-side transfer');
      return null;
    }

    // IDEMPOTENCY. VFD re-delivers a wallet alert when it does not get a
    // prompt 2xx, and it had every reason to: this handler used to await a
    // credit email against a mail server that never answered, so the webhook
    // took ~30s and VFD timed out and sent it again.
    //
    // On the second delivery the ledger credit below ran a SECOND time before
    // Transfer.create hit the unique index on `reference` and threw - so the
    // customer's ledger was credited twice for one real deposit while only
    // one transfer record existed. Check first and return the record we
    // already have.
    const existing = await Transfer.findOne({ reference: body.reference });
    if (existing) {
      logger.info(
        { reference: body.reference, account: body.account_number },
        'Wallet alert already processed - ignoring duplicate delivery'
      );
      return existing;
    }

    const userAccountRes = await TransferService.vfdProvider.getAccountInfo(user.user_metadata.accountNo || "");
    if (!userAccountRes.data) return null;

    const traceId = body?.session_id || body.reference;

    // Ledger credit
    await LedgerService.createEntry({
      traceId,
      userId: String(user._id),
      account: `user_wallet:${user._id}`,
      entryType: 'CREDIT',
      category: 'transfer',
      amount: body.amount,
      status: 'COMPLETED',
      relatedTo: body.reference,
      meta: {
        originatorName: body.originator_account_name,
        originatorAccount: body.originator_account_number,
        bank: body.originator_bank
      }
    });

    // Transfer record
    const txn = await Transfer.create({
      userId: user._id,
      traceId,
      fromAccount: body.originator_account_number,
      toAccount: body.account_number,
      amount: body.amount,
      transferType: body.originator_bank === "999999" ? 'intra' : "inter",
      status: 'COMPLETED',
      reference: body.reference,
      remark: body.originator_narration,
      bankCode: body.originator_bank,
      providerRef: body.session_id,
      // This webhook only runs for genuinely external credits now (intra is
      // skipped above), so `user` (the receiver) is unambiguously the
      // receiving party and body.originator_* is unambiguously the sender.
      senderName: body.originator_account_name,
      beneficiaryName: `${user.user_metadata?.first_name || ""} ${user.user_metadata?.surname || ""}`.trim() || undefined,
    });

    await User.findOneAndUpdate(
      { _id: user._id },
      { user_metadata: { ...user.user_metadata, wallet: String(userAccountRes.data.accountBalance) } },
      { new: true, upsert: true }
    )

    // Do not await: a webhook that waits on the mail server is a webhook the
    // provider times out and re-delivers, which is how the duplicate credits
    // above were created in the first place.
    NotificationService.sendCreditAlert(user, body.amount, body.originator_account_name, body.reference)
      .catch((emailError: any) =>
        logger.warn({ error: emailError?.message, reference: body.reference }, 'Credit alert email failed (non-fatal)')
      );

    return txn;
  }
}
