import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";

// Load environment variables from .env.
dotenv.config();

const apiKey = process.env.GEMINI_API_KEY;

if (!apiKey) {
  console.error("❌ Set GEMINI_API_KEY in .env to run this standalone test.");
  process.exit(1);
}

// Initialize the Google Gen AI client.
const ai = new GoogleGenAI({ apiKey });

async function testGeminiConnection() {
  console.log("🔄 Testing the Google Gemini API...");

  // Check which models are available to the configured account.
  const modelsToTest = [
    "gemini-2.5-flash",
    "gemini-1.5-flash",
    "gemini-1.5-pro",
    "gemini-2.0-flash-exp"
  ];

  for (const modelName of modelsToTest) {
    try {
      console.log(`\n👉 Testing ${modelName}...`);
      const response = await ai.models.generateContent({
        model: modelName,
        contents: "Hello, reply with just 'OK' if you can read this.",
      });

      console.log(`✅ ${modelName} responded successfully.`);
      console.log(`Model response`, response.text?.trim());
      console.log(`\n🎉 This confirms access through Google, independently of Secretary’s OpenRouter configuration.`);
      return;
    } catch (error: any) {
      console.log(`❌ Request to ${modelName} failed.`, error?.message || error);
    }
  }

  console.log("\n❌ No model responded. Check the API key and model access in Google AI Studio.");
}

testGeminiConnection();
