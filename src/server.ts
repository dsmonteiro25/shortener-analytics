import { app } from './app';
import dotenv from 'dotenv';
import './workers/analyticsWorker'; // Inicia o consumidor da fila BullMQ

dotenv.config();

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`🚀 Servidor rodando em http://localhost:${PORT}`);
  console.log(`👷 Worker do BullMQ escutando jobs na fila 'analytics-queue'...`);
});