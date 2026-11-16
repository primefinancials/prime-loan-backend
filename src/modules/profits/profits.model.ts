// src/models/Profit.ts
import { Schema, model, Document } from "mongoose";
import { getCollectionName } from '../../shared/utils/collection.utils';

export interface Profit extends Document {
  reference: string; // transaction or trade ID
  userId: string;
  source: "transaction" | "bill-payment" | "loan" | "savings" | "escrow" | "marketplace";
  amount: number;
  percentage: number;
  type: "realized" | "unrealized";
  isRealized: boolean;
  realizedAt?: Date;
  /**
   * Set while a sweep is in flight. Two things try to collect a fee - the
   * request that earned it, and the profit-realization worker that exists to
   * retry the ones that failed - so without a claim they can both sweep the
   * same profit and charge the customer twice.
   */
  sweepStartedAt?: Date | null;
  date: Date;
  description?: string;
}

const ProfitSchema = new Schema<Profit>(
  {
    reference: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    source: { type: String, enum: ["transaction", "bill-payment", "loan", "savings", "escrow", "marketplace"], required: true },
    amount: { type: Number, required: true },
    percentage: { type: Number, default: 0 },
    type: { type: String, enum: ["realized", "unrealized"], required: true },
    isRealized: { type: Boolean, required: true },
    realizedAt: { type: Date },
    sweepStartedAt: { type: Date, default: null },
    date: { type: Date, default: Date.now },
    description: { type: String },
  },
  { timestamps: true, collection: getCollectionName('profits') }
);

export default model<Profit>("Profit", ProfitSchema);
