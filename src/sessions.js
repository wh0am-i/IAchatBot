import fs from "fs";
import path from "path";

const AUTH_DIR = "./auth";

export async function clean_sessions() {
    if (fs.existsSync(AUTH_DIR)) {
        const files = fs.readdirSync(AUTH_DIR);

        for (const file of files) {
            if (file.startsWith("session-")) {
                fs.unlinkSync(path.join(AUTH_DIR, file));
            }
        }

        console.log("🧼 Sessões cryptográficas (session-*) removidas para evitar BAD MAC.");
    } else {
        console.log("Pasta auth não encontrada.");
    }
}
