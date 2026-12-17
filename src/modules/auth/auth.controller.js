import { BadRequestError } from '#src/core/errors/index.js';
import { sendCreated, sendSuccess } from '#src/core/http/api-response.js';
import { toIndianMobileE164 } from '#src/modules/users/phone.js';

import { authService } from './auth.service.js';
import { OTP_LENGTH } from './otp.js';
import { whatsappOtpService } from './whatsapp-otp.service.js';

const INVALID_PHONE = 'Enter a valid 10-digit Indian mobile number.';

function requirePhone(body) {
  const phone = toIndianMobileE164(body?.phone);
  if (!phone) throw new BadRequestError(INVALID_PHONE);
  return phone;
}

export const authController = {
  /** POST /api/auth/whatsapp/send-otp  { phone } */
  async sendOtp(req, res) {
    const result = await whatsappOtpService.sendCode(requirePhone(req.body));
    res.json({ success: true, ...result });
  },

  /** POST /api/auth/whatsapp/verify-otp  { phone, code, name? } */
  async verifyOtp(req, res) {
    const phone = requirePhone(req.body);
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!new RegExp(`^\\d{${OTP_LENGTH}}$`).test(code)) {
      throw new BadRequestError(`Enter the ${OTP_LENGTH}-digit code.`);
    }
    const name =
      typeof req.body?.name === 'string' && req.body.name.trim()
        ? req.body.name.trim().slice(0, 80)
        : undefined;

    const { customToken, isNewUser } = await whatsappOtpService.verifyCode(phone, code, name);
    res.json({ success: true, customToken, isNewUser });
  },

  /** GET /api/auth/me */
  async me(req, res) {
    sendSuccess(res, await authService.me(req.auth));
  },

  /** POST /api/auth/profile */
  async createProfile(req, res) {
    const result = await authService.createProfile(req.auth, req.body);
    if (result.created) sendCreated(res, result);
    else sendSuccess(res, result);
  },
};
