export function isKinesisWrapperSupplyId(id: string): boolean {
  return id === "kau-kinesis" || id === "kag-kinesis";
}
