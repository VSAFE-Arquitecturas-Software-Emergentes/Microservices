# Demostración de VSafe

VSafe aplica **IA/ML con ONNX Runtime** en Risk Assessment y **blockchain con Solidity y Ethereum Sepolia** en Incident Reporting. Qwen3 es el asistente de la primera tecnología. Se ejecuta en la CPU del servicio con pesos locales y sin pagar por consulta a una API.

## IA con datos municipales

El CSV del CCO de San Juan de Miraflores trae 2 592 filas del 16 de mayo al 10 de junio de 2026. Pasaron los filtros 2 573 filas. El experimento usa 64 celdas de aproximadamente 500 m observadas antes del corte de entrenamiento y franjas completas de seis horas. El objetivo es la presencia de al menos un registro municipal en la siguiente franja. La prueba se realiza con fechas posteriores al entrenamiento y la validación. La fuente incluye intervenciones de orden público, obstrucciones y asistencias. [Registro abierto de la municipalidad](https://www.datosabiertos.gob.pe/dataset/relaci%C3%B3n-de-incidencias-atendidas-por-el-centro-de-control-de-operaciones-cco-municipalidad)

| Prueba temporal                          | Resultado |
| ---------------------------------------- | --------: |
| Muestras celda y franja                  |     1 344 |
| ROC AUC                                  |     0,689 |
| Error de Brier de ONNX                   |     0,205 |
| Error de Brier del modelo base constante |     0,221 |

El índice de una ruta promedia las predicciones de sus celdas cubiertas en el corte del **5 de junio de 2026 a las 06:00 en Lima**. Para mostrarlo, el piloto exige al menos 80% de la longitud aproximada del recorrido dentro de celdas conocidas. Su alcance es actividad histórica registrada en el periodo observado. El riesgo vigente tiene su propia política de abstención. [Ficha y artefacto del modelo](../packages/models/municipal-activity.json)

1. Abre [Explorar en la demo local](http://127.0.0.1:5173/explore). Pulsa **Probar cobertura de SJM**. La opción A–B de prueba muestra **79/100**, **100% de cobertura histórica** y 100 registros de esa celda anteriores al corte. En el entorno local, la geometría del recorrido es simulada.
2. Abre **Datos, métricas y límites del modelo**. Explica que ROC AUC mide la capacidad de ordenar celdas con registros por delante de celdas sin registros en la prueba. Brier mide el error de las probabilidades de ese objetivo. Su lectura mejora al bajar.
3. Escribe **¿Qué significa el índice de mi recorrido?** y pulsa **Consultar**. Muestra **Consulta elegida por Qwen3 · ONNX** y abre **Modelo y herramientas consultadas**. Qwen escoge entre consultas permitidas y VSafe responde con los valores del modelo y de la ruta autorizada. El modo guiado de respaldo se identifica como tal. [Prueba de extremo a extremo](validation/emerging.json)
4. Compara Parque Kennedy y Parque del Amor para ver un recorrido fuera de la cobertura histórica del piloto. En modo real, el modelo de riesgo vigente todavía se abstiene con `UNKNOWN / MODEL_NOT_VALIDATED`.

## Auditoría blockchain

1. Abre **Mis reportes** en la demo local y crea un reporte académico de prueba. Pulsa **Comprobar integridad del registro**. Si está pendiente, comprueba de nuevo hasta obtener el resultado.
2. Señala la versión, el estado, la red, el contrato y el hash de transacción. La prueba local comprueba un recibo exitoso, obtiene `VERIFIED`, altera un campo de la copia de ensayo y detecta `MISMATCH`. Al restaurarlo, vuelve a `VERIFIED`. [Resultado registrado en Hardhat](validation/emerging.json)
3. Abre los dos anclajes de VSafe en Sepolia. Ambos se confirmaron el **12 de noviembre de 2026**. La segunda comprobación consultó el contrato mediante JSON-RPC y cotejó el bytecode, los compromisos y las transacciones con el respaldo histórico. [Primer anclaje](https://eth-sepolia.blockscout.com/tx/0xaf0f0acabe00f9ab1b3a58099283508ae06a6d1904ad3b7f8046675933759244) · [Segundo anclaje](https://eth-sepolia.blockscout.com/tx/0x318b296e3b57cd267bae80742ce81d6967732b7946b24e814e8028348a2170e4) · [Comprobación del 3 de diciembre](validation/sepolia-readonly.json)
4. Para explicar la recuperación, muestra el hash pendiente y el hash confirmado en el JSON de ensayo. Un segundo proceso retransmitió la misma transacción después de que saliera de la cola de Hardhat. Se minó una sola y un tercer proceso comprobó `VERIFIED`. [Prueba de recuperación](validation/audit-recovery.json)

## Preparación y comandos

La demo funciona en la computadora con PostgreSQL/PostGIS, RabbitMQ, Hardhat, ONNX Runtime y Qwen3. `DATA_MODE=demo` genera los recorridos sin consumir Mapbox. Hardhat utiliza saldo de prueba local. El primer arranque necesita internet para descargar los pesos fijados de Qwen3, aproximadamente 410 MB. [Modelo Qwen3](https://huggingface.co/Qwen/Qwen3-0.6B)

En una instalación nueva de Windows, usa Node 24 y PostgreSQL 18. Clona `Microservices` y `WebApp` como carpetas hermanas e instala las dependencias desde Microservices. El setup prepara PostgreSQL en 55436, RabbitMQ en 5676 y Hardhat en 8545. [Preparación nativa](../README.md#desarrollo-local)

```powershell
# En repositories/Microservices
npm ci
npm ci --prefix ../WebApp
npm run setup
```

Con la infraestructura local levantada y la `.env` de demo, ejecuta el arranque. El comando comprueba la configuración local, aplica las migraciones pendientes, inicia los servicios requeridos y espera `READY` desde la WebApp. Si Risk Assessment ya estaba ejecutándose con el asistente desactivado, reinicia ese proceso de esta copia para que reciba la configuración.

```powershell
npm run demo:gratis
npm run test:integration
npm run assistant:measure
npm run test:live-risk
```

Abre [Explorar](http://127.0.0.1:5173/explore). La WebApp usa `/api/v1` desde `src/shared/infrastructure/http-client.ts`. El proxy Vite en `vite.config.ts` apunta a `http://127.0.0.1:3100`. En Cloudflare Pages el destino se configura en `API_ORIGIN`.

La prueba específica `npm run test:audit-recovery` modifica la minería de la red de ensayo durante unos segundos. Ejecútala con un Hardhat dedicado y el proceso habitual de Incident Reporting detenido. Restablece la minería al terminar.

Para regenerar el ONNX municipal, guarda el CSV de la ficha oficial en `.local/datasets/sjm-20260610.csv` bajo Microservices. Ejecuta `npm run model:train:municipal` y `npm test`. El README y la ficha conservan la fuente y la huella del archivo.

## Alcance para la exposición

- **IA ejecutada en la demo.** ONNX genera el índice histórico y Qwen3 hace la selección de consultas en CPU. La medición local procesó 12 preguntas, p95 de 531 ms y pico de 792 MiB en el proceso. [Medición](validation/assistant-performance.json)
- **Pronóstico vigente.** La canalización de evaluación está probada y requiere una serie reciente con cobertura y procedencia verificables para activar un modelo en modo real. [Criterios y comandos](RIESGO-VIGENTE.md)
- **Blockchain ejecutada en la demo.** Cada anclaje nuevo de la exposición se mina en Hardhat. Los dos anclajes en Sepolia ya están disponibles para verificación gratuita. Una escritura nueva en Sepolia requiere la cuenta autorizada del contrato y ETH de prueba obtenido en un faucet gratuito. [Red de pruebas y faucets](https://ethereum.org/en/developers/docs/networks/#sepolia)
- **Demo pública.** La versión local está lista para la exposición. Publicar esa versión requiere acceso a los repositorios, a los servicios desplegados y capacidad verificada dentro de la cuota gratuita. [Configuración de despliegue](DEPLOYMENT.md)
