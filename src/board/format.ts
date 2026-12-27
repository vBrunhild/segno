const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 4,
});

export const formatDollars = (amount: number) => dollars.format(amount);

export const formatCost = (run: {
  readonly cost: number;
  readonly isCostComplete: boolean;
}) => `${run.isCostComplete ? "" : "at least "}${formatDollars(run.cost)}`;

export const formatTime = (time: string) => new Date(time).toLocaleString();
