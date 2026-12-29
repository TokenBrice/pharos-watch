export function isGroupChatType(chatType: string | null | undefined): boolean {
  return chatType === "group" || chatType === "supergroup";
}

export function isChannelChatType(chatType: string | null | undefined): boolean {
  return chatType === "channel";
}
