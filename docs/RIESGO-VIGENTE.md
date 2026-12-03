# Validación del modelo de reportes vigentes

El modelo de Risk Assessment estima si VSafe publicará al menos un reporte dentro de 200 m del corredor en las próximas seis horas. El resultado depende de la cobertura, frecuencia y calidad del reporte. El índice histórico de intervenciones municipales usa su propio modelo y periodo.

## Datos del estudio

1. El equipo registra por anticipado los corredores observados, sus sectores y la disponibilidad de captura en cada franja. La ausencia de un registro solo sirve como muestra negativa si esa franja se observó. Usa al menos 35 días completos y un sector reservado separado de los corredores de entrenamiento.
2. El plan JSON incluye `reference`, `from`, `through`, `heldOutSector` y `corridors`. Las fechas deben estar en UTC, sobre cortes de seis horas. Cada corredor incluye `id`, `sector` y `coordinates`, una lista ordenada de pares `[longitud, latitud]`. La referencia apunta a la documentación del piloto y de su cobertura.
3. La exportación toma solo eventos `IncidentPublished` reales desde la base de Incident Reporting, con ubicación aproximada, categoría y marcas de tiempo. Se ejecuta en una transacción de lectura con `VSAFE_STUDY_SOURCE_DATABASE_URL`. El archivo queda en `.local/datasets`.

La copia de ensayo revisada contiene cero reportes reales publicados. El CSV de San Juan de Miraflores permite evaluar la actividad municipal histórica hasta junio de 2026. El recurso reciente de MININTER publica agregados mensuales por ámbito geográfico. Para activar este modelo se necesitan fechas y coordenadas de cada reporte, más evidencia de observación del corredor. [Datos abiertos de San Juan de Miraflores](https://www.datosabiertos.gob.pe/dataset/relaci%C3%B3n-de-incidencias-atendidas-por-el-centro-de-control-de-operaciones-cco-municipalidad) · [Datos abiertos de MININTER](https://www.datosabiertos.gob.pe/dataset/denuncias-policiales/resource/77a31770-312f-46f1-90bf-ca1fdfa8339e)

## Entrenamiento y activación

En Microservices, configura `VSAFE_STUDY_SOURCE_DATABASE_URL` con el acceso autorizado de lectura y `VSAFE_STUDY_DATABASE_URL` con una base PostgreSQL/PostGIS local de ensayo. Usa la ruta que imprima el exportador para el entrenamiento.

```powershell
$study = npm run --silent model:export:study -- .local/plan-corredores.json | ConvertFrom-Json
npm run model:train:live -- $study.destination
```

El entrenamiento reconstruye con PostGIS la evidencia disponible en cada corte, sin usar publicaciones posteriores como entrada. Evalúa un periodo posterior de los corredores de entrenamiento y un sector geográfico reservado. La validación y ambas pruebas requieren al menos 12 ejemplos de cada clase, ROC AUC de 0,60 o más y menor error de Brier que la referencia constante. La ficha incluye huellas del dataset y de ONNX, métricas, celdas evaluadas y fecha de vencimiento.

Configura `MODEL_PATH` y `MODEL_METADATA_PATH` para Risk Assessment con el artefacto y la ficha publicados por un estudio aceptado. Reinicia el servicio en `DATA_MODE=real`. Solo la evidencia dentro de las celdas evaluadas, con proyección reciente y modelo vigente, puede producir una evaluación. Cuando falta una condición, la respuesta conserva `UNKNOWN` e indica la causa. El modelo vence 30 días después de la ventana final del estudio.

```powershell
npm run test:live-risk
```

La prueba reproducible recorre entrenamiento, evaluación y predicción ONNX con datos simulados en PostgreSQL local. También comprueba que Risk Assessment rechaza ese artefacto para pronósticos reales. [Resultado de canalización](validation/live-risk-pipeline.json)
