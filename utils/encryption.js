import CryptoJS from 'crypto-js';
import dotenv from 'dotenv';

dotenv.config();

const SECRET = process.env.ENCRYPTION_SECRET || 'default_secret_change_me_xxx';

export function encrypt(text) {
  if (!text) return null;
  return CryptoJS.AES.encrypt(text, SECRET).toString();
}

export function decrypt(ciphertext) {
  if (!ciphertext) return null;
  try {
    const bytes = CryptoJS.AES.decrypt(ciphertext, SECRET);
    return bytes.toString(CryptoJS.enc.Utf8);
  } catch (err) {
    console.error('Decryption error:', err.message);
    return null;
  }
}
