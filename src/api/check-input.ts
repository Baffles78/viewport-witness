import { z } from 'zod'

export const createCheckSchema = z.object({ url: z.string().url().max(2048) }).strict()

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      validatedCheckUrl?: string
    }
  }
}
