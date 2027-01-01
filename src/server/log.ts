/** Nur selbst formulierte Texte loggen – niemals Header, Anfragen oder Eingaben. */
function write(level: string, message: string): void {
  process.stdout.write(`${new Date().toISOString()} ${level} ${message}\n`);
}

export const log = {
  info: (message: string) => write('INFO ', message),
  warn: (message: string) => write('WARN ', message),
  error: (message: string) => write('FEHLER', message),
};
