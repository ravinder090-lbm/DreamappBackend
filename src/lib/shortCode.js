import crypto from "crypto";

// Unambiguous alphabet (excludes 0/O/1/I/l so staff can type codes easily on TV remotes)
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz";
export const SHORT_CODE_REGEX = /^[A-Za-z0-9]{4,16}$/;

export function generateShortCode(length = 6) {
  const bytes = crypto.randomBytes(length);
  let code = "";
  for (let i = 0; i < length; i++) {
    code += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return code;
}

export async function generateUniqueShortCode(SubAdminModel, length = 6) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = generateShortCode(length);
    const existing = await SubAdminModel.findOne({
      where: { shortCode: candidate },
      attributes: ["id"],
    }).catch(() => null);
    if (!existing) return candidate;
  }
  return generateShortCode(length + 2);
}

export async function ensureSubAdminShortCode(subAdmin, SubAdminModel) {
  if (!subAdmin) return "";
  if (subAdmin.shortCode && SHORT_CODE_REGEX.test(subAdmin.shortCode)) {
    return subAdmin.shortCode;
  }
  const code = await generateUniqueShortCode(SubAdminModel);
  await SubAdminModel.update({ shortCode: code }, { where: { id: subAdmin.id } });
  subAdmin.shortCode = code;
  return code;
}
