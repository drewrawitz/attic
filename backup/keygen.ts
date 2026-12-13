import { generateHybridIdentity, identityToRecipient } from "age-encryption";

// `vp run backup:keygen`: a new age key pair to encrypt backups with (ADR 0018). It writes
// nothing. The private key is printed for the User to keep, and only the public key goes in
// .env. The key is a post-quantum hybrid: a backup is kept for years, so it is encrypted
// against what may break it later too. age 1.3 or later opens it.

const identity = await generateHybridIdentity();
const recipient = await identityToRecipient(identity);

console.log(`A new key pair for backups.

1. Save this private key in your password manager. It is the only way to open a backup, and
   it is printed once and kept nowhere else:

${identity}

2. Put this public key in .env. It can encrypt a backup but cannot open one:

ATTIC_BACKUP_RECIPIENT=${recipient}

Then clear your terminal. To open a backup, install age 1.3 or later and run
  age -d -i <file with the private key> attic-backup-....zip.age > attic-backup.zip`);
