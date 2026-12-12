// Manual run:  npx tsx src/scripts/migrate-workpulse.ts   (safe to repeat; it also runs automatically when the API starts)
import 'dotenv/config';
import mongoose from 'mongoose';
import { migrateWorkpulse } from '../modules/workpulse/workpulse.jobs';
(async () => {
  await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/telecaller_system');
  console.log('Migration result:', await migrateWorkpulse()); await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
