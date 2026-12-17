export class SecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecurityError";
  }
}

export function isAllowPrivateTargets(): boolean {
  return process.env.ALLOW_PRIVATE_TARGETS === "true";
}

let warnedPrivateTargets = false;
export function warnPrivateTargetsIfNeeded(): void {
  if (isAllowPrivateTargets() && !warnedPrivateTargets) {
    warnedPrivateTargets = true;
    console.warn(
      "[urlGuard] WARNING: ALLOW_PRIVATE_TARGETS is enabled; local and private targets are allowed for development.",
    );
  }
}

/**
 * Parses IPv4 representation (dotted decimal, dword/integer, hex, octal, shortened 2/3-part)
 * into a 32-bit unsigned numeric integer.
 * Returns null if not a valid IPv4 representation.
 */
export function parseIpv4ToNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Standalone hex integer (e.g. 0x7f000001)
  if (/^0x[0-9a-f]+$/i.test(trimmed)) {
    const val = parseInt(trimmed, 16);
    if (!Number.isNaN(val) && val >= 0 && val <= 0xffffffff) {
      return val >>> 0;
    }
    return null;
  }

  // Standalone octal integer with leading zero (e.g. 017700000001)
  if (/^0[0-7]+$/.test(trimmed)) {
    const val = parseInt(trimmed, 8);
    if (!Number.isNaN(val) && val >= 0 && val <= 0xffffffff) {
      return val >>> 0;
    }
    return null;
  }

  // Standalone decimal integer (e.g. 2130706433)
  if (/^\d+$/.test(trimmed)) {
    const val = parseInt(trimmed, 10);
    if (!Number.isNaN(val) && val >= 0 && val <= 0xffffffff) {
      return val >>> 0;
    }
    return null;
  }

  // Dotted notation (1 to 4 parts)
  const parts = trimmed.split(".");
  if (parts.length >= 1 && parts.length <= 4) {
    const nums: number[] = [];
    for (const part of parts) {
      if (/^0x[0-9a-f]+$/i.test(part)) {
        nums.push(parseInt(part, 16));
      } else if (/^0[0-7]+$/.test(part)) {
        nums.push(parseInt(part, 8));
      } else if (/^\d+$/.test(part)) {
        nums.push(parseInt(part, 10));
      } else {
        return null;
      }
    }
    if (nums.some((n) => Number.isNaN(n) || n < 0)) return null;

    if (nums.length === 1) {
      if (nums[0] > 0xffffffff) return null;
      return nums[0] >>> 0;
    } else if (nums.length === 2) {
      if (nums[0] > 0xff || nums[1] > 0xffffff) return null;
      return ((nums[0] << 24) | nums[1]) >>> 0;
    } else if (nums.length === 3) {
      if (nums[0] > 0xff || nums[1] > 0xff || nums[2] > 0xffff) return null;
      return ((nums[0] << 24) | (nums[1] << 16) | nums[2]) >>> 0;
    } else if (nums.length === 4) {
      if (nums.some((n) => n > 0xff)) return null;
      return ((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0;
    }
  }

  return null;
}

/**
 * Checks if a 32-bit unsigned integer falls into any private, loopback, multicast, or restricted IPv4 CIDRs.
 */
export function inIpv4RestrictedRange(num: number): boolean {
  if (((num & 0xff000000) >>> 0) === 0x00000000) return true;
  if (((num & 0xff000000) >>> 0) === 0x0a000000) return true;
  if (((num & 0xffc00000) >>> 0) === 0x64400000) return true;
  if (((num & 0xff000000) >>> 0) === 0x7f000000) return true;
  if (((num & 0xffff0000) >>> 0) === 0xa9fe0000) return true;
  if (((num & 0xfff00000) >>> 0) === 0xac100000) return true;
  if (((num & 0xffffff00) >>> 0) === 0xc0000000) return true;
  if (((num & 0xffffff00) >>> 0) === 0xc0000200) return true;
  if (((num & 0xffffff00) >>> 0) === 0xc0586300) return true;
  if (((num & 0xffff0000) >>> 0) === 0xc0a80000) return true;
  if (((num & 0xfffe0000) >>> 0) === 0xc6120000) return true;
  if (((num & 0xffffff00) >>> 0) === 0xc6336400) return true;
  if (((num & 0xffffff00) >>> 0) === 0xcb007100) return true;
  if (((num & 0xf0000000) >>> 0) === 0xe0000000) return true;
  if (((num & 0xf0000000) >>> 0) === 0xf0000000) return true;
  return false;
}

/**
 * Parses IPv6 address into exactly 16 bytes.
 * Supports compressed format (::), IPv4-mapped (::ffff:127.0.0.1), and hex formats.
 */
export function parseIpv6Bytes(ipStr: string): number[] | null {
  let ip = ipStr.trim().toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) {
    ip = ip.slice(1, -1);
  }
  const zoneIndex = ip.indexOf("%");
  if (zoneIndex !== -1) {
    ip = ip.slice(0, zoneIndex);
  }

  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const parts = ip.slice(lastColon + 1).split(".").map(Number);
    if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) {
      return null;
    }
    const h1 = (((parts[0] << 8) | parts[1]) >>> 0).toString(16);
    const h2 = (((parts[2] << 8) | parts[3]) >>> 0).toString(16);
    ip = ip.slice(0, lastColon) + ":" + h1 + ":" + h2;
  }

  const parts = ip.split("::");
  if (parts.length > 2) return null;

  const head: number[] = [];
  const tail: number[] = [];

  if (parts[0]) {
    for (const item of parts[0].split(":")) {
      if (!/^[0-9a-f]{1,4}$/i.test(item)) return null;
      const val = parseInt(item, 16);
      head.push((val >> 8) & 0xff, val & 0xff);
    }
  }

  if (parts.length === 2 && parts[1]) {
    for (const item of parts[1].split(":")) {
      if (!/^[0-9a-f]{1,4}$/i.test(item)) return null;
      const val = parseInt(item, 16);
      tail.push((val >> 8) & 0xff, val & 0xff);
    }
  }

  const fill = 16 - (head.length + tail.length);
  if (parts.length === 2) {
    if (fill < 0) return null;
    return [...head, ...new Array(fill).fill(0), ...tail];
  }
  return head.length === 16 ? head : null;
}

/**
 * Checks if 16-byte IPv6 falls into loopback, private, ULA, link-local, multicast,
 * documentation, or embedded IPv4 restricted ranges.
 */
export function inIpv6RestrictedRange(bytes: number[]): boolean {
  if (bytes.every((b) => b === 0)) return true;
  if (bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1) return true;
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true;
  if ((bytes[0] & 0xfe) === 0xfc) return true;
  if (bytes[0] === 0xff) return true;
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true;
  if (bytes[0] === 0x01 && bytes[1] === 0x00 && bytes.slice(2, 8).every((b) => b === 0)) return true;
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && (bytes[3] & 0xf0) === 0x20) return true;

  if (bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    const num = ((bytes[12] << 24) | (bytes[13] << 16) | (bytes[14] << 8) | bytes[15]) >>> 0;
    return inIpv4RestrictedRange(num);
  }
  if (bytes.slice(0, 12).every((b) => b === 0)) {
    const num = ((bytes[12] << 24) | (bytes[13] << 16) | (bytes[14] << 8) | bytes[15]) >>> 0;
    return inIpv4RestrictedRange(num);
  }
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    bytes.slice(4, 12).every((b) => b === 0)
  ) {
    const num = ((bytes[12] << 24) | (bytes[13] << 16) | (bytes[14] << 8) | bytes[15]) >>> 0;
    return inIpv4RestrictedRange(num);
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    const num = ((bytes[2] << 24) | (bytes[3] << 16) | (bytes[4] << 8) | bytes[5]) >>> 0;
    return inIpv4RestrictedRange(num);
  }

  return false;
}

/**
 * Determines whether an IP address (IPv4 or IPv6) is private, loopback, link-local,
 * multicast, unspecified, reserved, or metadata.
 */
export function isIpPrivateOrRestricted(rawIp: string): boolean {
  const ip = rawIp.trim();
  const v4Num = parseIpv4ToNumber(ip);
  if (v4Num !== null) {
    return inIpv4RestrictedRange(v4Num);
  }

  const v6Bytes = parseIpv6Bytes(ip);
  if (v6Bytes !== null) {
    return inIpv6RestrictedRange(v6Bytes);
  }

  return true;
}

/**
 * Checks if a hostname or IP targets known cloud metadata services.
 * Cloud metadata endpoints must be blocked unconditionally.
 */
export function isCloudMetadataTarget(hostnameOrIp: string): boolean {
  const target = hostnameOrIp.trim().toLowerCase();
  if (
    target === "169.254.169.254" ||
    target === "169.254.170.2" ||
    target === "100.100.100.200" ||
    target === "fd00:ec2::254" ||
    target === "metadata.google.internal" ||
    target === "metadata" ||
    target === "instance-data"
  ) {
    return true;
  }

  const v4Num = parseIpv4ToNumber(target);
  if (v4Num !== null) {
    if (v4Num === 0xa9fea9fe || v4Num === 0xa9feaa02 || v4Num === 0x646464c8) {
      return true;
    }
  }

  const v6Bytes = parseIpv6Bytes(target);
  if (v6Bytes !== null) {
    if (
      v6Bytes[0] === 0xfd &&
      v6Bytes[1] === 0x00 &&
      v6Bytes[2] === 0x0e &&
      v6Bytes[3] === 0xc2 &&
      v6Bytes.slice(4, 14).every((b) => b === 0) &&
      v6Bytes[14] === 0x02 &&
      v6Bytes[15] === 0x54
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Checks if a hostname is an internal, local, or reserved domain name.
 */
export function isInternalHostname(hostname: string, allowPrivate = false): boolean {
  const host = hostname.trim().toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".docker.internal") ||
    host.endsWith(".docker") ||
    host.endsWith(".corp") ||
    host.endsWith(".lan") ||
    host.endsWith(".home") ||
    host.endsWith(".priv") ||
    host.endsWith(".intranet") ||
    host.endsWith(".invalid") ||
    host.endsWith(".onion") ||
    host.endsWith(".arpa")
  ) {
    return true;
  }
  if (isCloudMetadataTarget(host)) return true;

  const internalContainerNames = [
    "postgres",
    "ai_qa_postgres",
    "backend",
    "ai_qa_backend",
    "dashboard",
    "ai_qa_dashboard",
    "database",
    "db",
  ];
  if (internalContainerNames.includes(host)) {
    return true;
  }

  if (!host.includes(".") && !allowPrivate) {
    return true;
  }

  return false;
}
