import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";

// لود کردن متغیرهای محیطی از فایل .env
dotenv.config();

const apiKey = process.env.GEMINI_API_KEY;

if (!apiKey) {
  console.error("❌ خطا: کلید GEMINI_API_KEY در فایل .env یافت نشد!");
  process.exit(1);
}

// مقداردهی اولیه کلاینت گوگل گن‌آی
const ai = new GoogleGenAI({ apiKey });

async function testGeminiConnection() {
  console.log("🔄 در حال ارسال درخواست تست به API گوگل...");
  
  // لیست مدل‌هایی که احتمال می‌دهیم روی اکانت شما فعال باشند
  const modelsToTest = [
    "gemini-2.5-flash",
    "gemini-1.5-flash",
    "gemini-1.5-pro",
    "gemini-2.0-flash-exp"
  ];

  for (const modelName of modelsToTest) {
    try {
      console.log(`\n👉 تست مدل: [ ${modelName} ] ...`);
      const response = await ai.models.generateContent({
        model: modelName,
        contents: "Hello, reply with just 'OK' if you can read this.",
      });

      console.log(`✅ موفق! مدل [ ${modelName} ] پاسخ داد:`);
      console.log(`پاسخ مدل:`, response.text?.trim());
      console.log(`\n🎉 این مدل کاملاً سالم است و روی حساب شما کار می‌کند! آن را در .env قرار دهید.`);
      return;
    } catch (error: any) {
      console.log(`❌ مدل [ ${modelName} ] خطا داد:`, error?.message || error);
    }
  }

  console.log("\n❌ هیچ‌کدام از مدل‌های تست‌شده پاسخ ندادند. لطفا اعتبار یا نوع کلید API خود را در Google AI Studio بررسی کنید.");
}

testGeminiConnection();