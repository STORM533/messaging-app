import { z } from "zod";

const maxMessageBytes = 2000;

export const objectId = z.string().regex(/^[0-9a-f]{24}$/);

export const messageBody = z
  .string()
  .min(1)
  .max(maxMessageBytes)
  .refine((value) => {
    const encoded = Buffer.from(value, "utf8");
    return (
      encoded.length <= maxMessageBytes && encoded.toString("utf8") === value
    );
  });

export const clientMessageId = z.string().regex(/^[\w-]{1,128}$/);

export const sendMessageInput = z.strictObject({
  chatId: objectId,
  clientMsgId: clientMessageId,
  body: messageBody,
});

export type SendMessageInput = z.infer<typeof sendMessageInput>;
