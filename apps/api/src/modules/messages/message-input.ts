import { z } from "zod";

const maxMessageBytes = 2000;

export const objectId = z.string().regex(/^[0-9a-f]{24}$/);

const body = z
  .string()
  .min(1)
  .max(maxMessageBytes)
  .refine((value) => {
    const encoded = Buffer.from(value, "utf8");
    return (
      encoded.length <= maxMessageBytes && encoded.toString("utf8") === value
    );
  });

export const sendMessageInput = z.strictObject({
  chatId: objectId,
  clientMsgId: z.string().regex(/^[\w-]{1,128}$/),
  body,
});

export type SendMessageInput = z.infer<typeof sendMessageInput>;
