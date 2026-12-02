const express = require("express");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const cors = require("cors");
const crypto = require("crypto");
const emailjs = require('@emailjs/nodejs');
const webpush = require('web-push');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

require("dotenv").config();

const db = require("./db");
const app = express();

if (!process.env.JWT_SECRET) {
    console.warn("⚠️ Advertencia: JWT_SECRET no está definido en las variables de entorno.");
}

app.use(cors());
app.use(express.json());
app.use(express.static("public"));

const perfilesDir = path.join(__dirname, 'public/imagenes/perfiles');
fs.mkdirSync(perfilesDir, { recursive: true });

// Configuración de almacenamiento inteligente con Multer para avatares duales (gris y color)
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, perfilesDir);
    },
    filename: (req, file, cb) => {
        let nombreBase = req.body.recompensa || req.body.titulo || "avatar";
        nombreBase = nombreBase
            .toLowerCase()
            .replace(/avatar:/g, '') 
            .trim()
            .normalize("NFD").replace(/[\u0300-\u036f]/g, "") 
            .replace(/\s+/g, '-'); 

        const tipoSufijo = file.fieldname === 'archivoGris' ? 'gris' : 'color';
        const uniqueSuffix = Date.now();

        cb(null, `avatar-${nombreBase}_${tipoSufijo}-${uniqueSuffix}${path.extname(file.originalname)}`);
    }
});
const upload = multer({ storage: storage });

// Configurar las llaves VAPID de seguridad
if (process.env.VAPID_EMAIL && process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    webpush.setVapidDetails(
        process.env.VAPID_EMAIL,
        process.env.VAPID_PUBLIC_KEY,
        process.env.VAPID_PRIVATE_KEY
    );
}

// ==========================================
// TRABA DE INACTIVIDAD (2 HORAS SIN USO)
// ==========================================
const TIEMPO_INACTIVIDAD_MS = 2 * 60 * 60 * 1000; // 2 horas
const ultimaActividadPorUsuario = new Map();

function registrarActividadUsuario(usuarioId) {
    if (!usuarioId) return;
    ultimaActividadPorUsuario.set(String(usuarioId), Date.now());
}

function limpiarSesionesExpiradas() {
    const ahora = Date.now();
    for (const [uid, ultimaMs] of ultimaActividadPorUsuario.entries()) {
        if (ahora - ultimaMs > TIEMPO_INACTIVIDAD_MS) {
            ultimaActividadPorUsuario.delete(uid);
        }
    }
}

setInterval(limpiarSesionesExpiradas, 15 * 60 * 1000);

// ==========================================
// HELPERS DE FECHA Y CÁLCULO DE RACHA
// ==========================================
function formatearFechaLocal(dateObj) {
    const anio = dateObj.getFullYear();
    const mes = String(dateObj.getMonth() + 1).padStart(2, "0");
    const dia = String(dateObj.getDate()).padStart(2, "0");
    return `${anio}-${mes}-${dia}`;
}

function normalizarFechaRegistro(valorFecha) {
    if (!valorFecha) return null;
    if (valorFecha instanceof Date) {
        return formatearFechaLocal(valorFecha);
    }
    const texto = String(valorFecha).trim();
    const matchIso = texto.match(/^(\d{4}-\d{2}-\d{2})/);
    return matchIso ? matchIso[1] : null;
}

function calcularRachaConsecutiva(movimientos) {
    if (!Array.isArray(movimientos) || movimientos.length === 0) {
        return 0;
    }

    const fechasConActividad = new Set();
    movimientos.forEach((mov) => {
        const fechaStr = normalizarFechaRegistro(mov.fecha);
        if (fechaStr) {
            fechasConActividad.add(fechaStr);
        }
    });

    if (fechasConActividad.size === 0) {
        return 0;
    }

    const hoy = new Date();
    hoy.setHours(0, 0, 0, 0);

    const ayer = new Date(hoy);
    ayer.setDate(ayer.getDate() - 1);

    const hoyStr = formatearFechaLocal(hoy);
    const ayerStr = formatearFechaLocal(ayer);

    let cursor = null;
    if (fechasConActividad.has(hoyStr)) {
        cursor = new Date(hoy);
    } else if (fechasConActividad.has(ayerStr)) {
        cursor = new Date(ayer);
    } else {
        return 0;
    }

    let racha = 0;
    while (fechasConActividad.has(formatearFechaLocal(cursor))) {
        racha++;
        cursor.setDate(cursor.getDate() - 1);
    }

    return racha;
}

// ==========================================
// VERIFICAR TOKEN + TRABA DE 2 HORAS SIN USO
// ==========================================
function verificarToken(req, res, next) {
    const bearerHeader = req.headers["authorization"];

    if (!bearerHeader) {
        return res.status(401).json({
            message: "Acceso denegado"
        });
    }

    const partes = bearerHeader.split(" ");
    const token = partes[1];

    if (!token) {
        return res.status(401).json({
            message: "Token inválido"
        });
    }

    jwt.verify(token, process.env.JWT_SECRET, (err, decoded) => {
        if (err) {
            return res.status(401).json({
                message: err.name === "TokenExpiredError"
                    ? "Sesión expirada por inactividad de 2 horas"
                    : "Token inválido",
                sesionExpirada: true
            });
        }

        const uidKey = String(decoded.id);
        const ahora = Date.now();
        const ultimaMs = ultimaActividadPorUsuario.get(uidKey);

        if (ultimaMs && (ahora - ultimaMs) > TIEMPO_INACTIVIDAD_MS) {
            ultimaActividadPorUsuario.delete(uidKey);
            return res.status(401).json({
                message: "Sesión cerrada automáticamente tras 2 horas sin uso",
                sesionExpirada: true
            });
        }

        ultimaActividadPorUsuario.set(uidKey, ahora);
        req.user = decoded;
        next();
    });
}

// ==========================================
// REGISTRO DE USUARIOS (Con detección de Admin)
// ==========================================
app.post("/registro", async (req, res) => {
    const { nombre, correo, password, saldo } = req.body;

    if (!nombre || !correo || !password) {
        return res.status(400).json({
            message: "Faltan datos"
        });
    }

    try {
        const hashedPassword = await bcrypt.hash(password, 10);
        
        const rolAsignado = (correo.trim().toLowerCase() === "equipoconsiente@gmail.com") ? "admin" : "usuario";

        const sql = `
            INSERT INTO usuarios
            (nombre, correo, password, saldo, rol)
            VALUES (?, ?, ?, ?, ?)
        `;

        db.query(
            sql,
            [nombre, correo.trim().toLowerCase(), hashedPassword, saldo ?? 0, rolAsignado],
            (err) => {
                if (err) {
                    console.error("Error al registrar usuario:", err);
                    return res.status(500).json({
                        message: "El correo ya está registrado o hay un error"
                    });
                }

                res.status(200).json({
                    message: "Usuario registrado correctamente"
                });
            }
        );
    } catch (error) {
        console.error(error);
        res.status(500).json({
            message: "Error del servidor"
        });
    }
});

// ==========================================
// INICIO DE SESIÓN
// ==========================================
app.post("/login", (req, res) => {
    const { correo, password } = req.body;

    if (!correo || !password) {
        return res.status(400).json({
            message: "Faltan datos"
        });
    }

    const correoLimpio = correo.trim().toLowerCase();

    db.query(
        "SELECT * FROM usuarios WHERE correo = ?",
        [correoLimpio],
        async (err, results) => {
            if (err) {
                console.error("Error durante login:", err);
                return res.status(500).json({
                    message: "Error del servidor"
                });
            }

            if (results.length === 0) {
                return res.status(401).json({
                    message: "Usuario no encontrado"
                });
            }

            try {
                const user = results[0];
                const validPassword = await bcrypt.compare(
                    password,
                    user.password
                );

                if (!validPassword) {
                    return res.status(401).json({
                        message: "Contraseña incorrecta"
                    });
                }

                const esAdmin = (correoLimpio === "equipoconsiente@gmail.com" || user.rol === "admin");
                const rolFinal = esAdmin ? "admin" : "usuario";

                if (esAdmin && user.rol !== "admin") {
                    db.query("UPDATE usuarios SET rol = 'admin' WHERE id = ?", [user.id]);
                }

                const token = jwt.sign(
                    { id: user.id, rol: rolFinal },
                    process.env.JWT_SECRET,
                    { expiresIn: "2h" }
                );

                registrarActividadUsuario(user.id);

                res.status(200).json({
                    message: "Login correcto",
                    token,
                    nombre: user.nombre,
                    correo: user.correo,
                    saldo: user.saldo,
                    rol: rolFinal,
                    expiraEnMs: TIEMPO_INACTIVIDAD_MS
                });
            } catch (error) {
                console.error(error);
                res.status(500).json({
                    message: "Error al iniciar sesión"
                });
            }
        }
    );
});

// ==========================================
// OBTENER PERFIL (CON CÁLCULO Y SINCRONIZACIÓN AUTOMÁTICA DE RACHA)
// ==========================================
app.get("/api/perfil", verificarToken, (req, res) => {
    const usuarioId = req.user.id; 

    db.query('SELECT fecha FROM movimientos WHERE usuario_id = ? ORDER BY fecha DESC', [usuarioId], (errMov, movs) => {
        if (errMov) {
            console.error("Error al consultar movimientos para racha:", errMov);
        }

        const diasRachaCalculada = errMov ? 0 : calcularRachaConsecutiva(movs);
        const hoyStrSql = formatearFechaLocal(new Date());

        db.query('UPDATE usuarios SET racha_dias = ?, ultimo_acceso = ? WHERE id = ?', [diasRachaCalculada, hoyStrSql, usuarioId], (errUpdate) => {
            if (errUpdate) console.error("Error al sincronizar racha en BD:", errUpdate);
        });

        db.query(
            "SELECT nombre, saldo, rol, racha_dias, avatar FROM usuarios WHERE id = ?",
            [usuarioId],
            (errPerfil, perfilResults) => {
                if (errPerfil) {
                    console.error("Error al obtener perfil:", errPerfil);
                    return res.status(500).json({ message: "Error al obtener datos" });
                }
                if (perfilResults.length === 0) return res.status(404).json({ message: "Usuario no encontrado" });
                res.json({
                    ...perfilResults[0],
                    racha_dias: diasRachaCalculada
                });
            }
        );
    });
});

// ==========================================
// ACTUALIZAR FOTO DE PERFIL / AVATAR
// ==========================================
app.put("/api/perfil/avatar", verificarToken, upload.single('avatar'), (req, res) => {
    const usuarioId = req.user.id;
    
    let rutaAvatar = req.body.avatarUrl || req.body.avatar;

    if (req.file) {
        rutaAvatar = `/imagenes/perfiles/${req.file.filename}`;
    }

    if (!rutaAvatar) {
        return res.status(400).json({ message: "No se proporcionó ninguna imagen o avatar válido." });
    }

    db.query(
        "UPDATE usuarios SET avatar = ? WHERE id = ?",
        [rutaAvatar, usuarioId],
        (err) => {
            if (err) {
                console.error("Error al actualizar avatar en BD:", err);
                return res.status(500).json({ message: "Error al actualizar la foto de perfil en el servidor." });
            }

            res.json({
                message: "Foto de perfil actualizada con éxito",
                avatar: rutaAvatar
            });
        }
    );
});

// ==========================================
// GUARDAR MOVIMIENTO
// ==========================================
app.post("/api/gastos", verificarToken, (req, res) => {
    const { categoria, monto, fecha } = req.body;
    const usuarioId = req.user.id;
    const montoNum = Number(monto);
    const tipo = req.body.tipo || "Gasto"; 

    if (!categoria || !Number.isFinite(montoNum) || montoNum <= 0 || !fecha) {
        return res.status(400).json({
            message: "Datos del movimiento inválidos"
        });
    }

    const sql = `
        INSERT INTO movimientos
        (usuario_id, tipo, categoria, monto, fecha)
        VALUES (?, ?, ?, ?, ?)
    `;

    db.query(
        sql,
        [usuarioId, tipo, categoria, montoNum, fecha],
        (err) => {
            if (err) {
                console.error(err);
                return res.status(500).json({
                    message: "Error al guardar en la base de datos"
                });
            }

            res.json({
                message: "Movimiento guardado correctamente"
            });
        }
    );
});

// ==========================================
// LISTA DE MOVIMIENTOS
// ==========================================
app.get("/api/lista-gastos", verificarToken, (req, res) => {
    const usuarioId = req.user.id;

    db.query(
        `SELECT id, tipo, categoria, monto, fecha
         FROM movimientos
         WHERE usuario_id = ?
         ORDER BY fecha DESC`,
        [usuarioId],
        (err, results) => {
            if (err) {
                console.error(err);
                return res.status(500).json({
                    message: "Error al obtener el historial"
                });
            }

            results.forEach(item => {
                if (item.categoria) {
                    item.categoria = item.categoria.replace(/\s\[meta_id:\d+\]/, '');
                }
            });

            res.json(results);
        }
    );
});

// ==========================================
// RESUMEN PARA GRÁFICAS
// ==========================================
app.get("/api/resumen-gastos", verificarToken, (req, res) => {
    const usuarioId = req.user.id;

    const sql = `
        SELECT categoria, categoria AS tipo, SUM(monto) AS total
        FROM movimientos
        WHERE usuario_id = ?
        GROUP BY categoria
    `;

    db.query(sql, [usuarioId], (err, results) => {
        if (err) {
            console.error(err);
            return res.status(500).json({
                message: "Error al obtener datos"
            });
        }

        results.forEach(row => {
            if (row.categoria) {
                row.categoria = row.categoria.replace(/\s\[meta_id:\d+\]/, '');
                row.tipo = row.categoria;
            }
        });

        res.json(results);
    });
});

// ==========================================
// ACTUALIZAR PERFIL (Usuario regular)
// ==========================================
app.put("/api/perfil", verificarToken, (req, res) => {
    const { nombre, saldo } = req.body;
    const usuarioId = req.user.id;

    if (!nombre || !Number.isFinite(Number(saldo))) {
        return res.status(400).json({
            message: "Datos del perfil inválidos"
        });
    }

    db.query(
        "UPDATE usuarios SET nombre = ?, saldo = ? WHERE id = ?",
        [nombre, Number(saldo), usuarioId],
        (err) => {
            if (err) {
                console.error(err);
                return res.status(500).json({
                    message: "Error al actualizar la base de datos"
                });
            }

            res.json({
                message: "Perfil actualizado correctamente"
            });
        }
    );
});

// ==========================================
// SOLICITAR RECUPERACIÓN DE CONTRASEÑA (Con EmailJS)
// ==========================================
app.post("/api/solicitar-recuperacion", async (req, res) => {
    const { correo } = req.body;

    if (!correo) {
        return res.status(400).json({
            message: "El correo es obligatorio"
        });
    }

    db.query(
        "SELECT id, nombre FROM usuarios WHERE correo = ?",
        [correo.trim().toLowerCase()],
        async (err, results) => {
            if (err) {
                console.error("Error en BD durante recuperación:", err);
                return res.status(500).json({
                    message: "Error del servidor"
                });
            }

            if (results.length === 0) {
                return res.status(404).json({
                    message: "El correo no está registrado"
                });
            }

            const usuarioNombre = results[0].nombre;
            const token = crypto.randomBytes(20).toString("hex");
            const expiracion = new Date(Date.now() + 3600000);

            db.query(
                `UPDATE usuarios
                 SET reset_token = ?, reset_expiracion = ?
                 WHERE correo = ?`,
                [token, expiracion, correo.trim().toLowerCase()],
                async (errUpdate) => {
                    if (errUpdate) {
                        console.error("Error al guardar token:", errUpdate);
                        return res.status(500).json({
                            message: "Error al guardar el token temporal"
                        });
                    }

                    try {
                        const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
                        const linkRestablecer = `${baseUrl}/restablecer.html?token=${token}`;

                        const templateParams = {
                            to_email: correo.trim().toLowerCase(),
                            to_name: usuarioNombre,
                            reset_link: linkRestablecer
                        };

                        await emailjs.send(
                            process.env.EMAILJS_SERVICE_ID,
                            process.env.EMAILJS_TEMPLATE_ID,
                            templateParams,
                            {
                                publicKey: process.env.EMAILJS_PUBLIC_KEY,
                                privateKey: process.env.EMAILJS_PRIVATE_KEY
                            }
                        );

                        console.log("Correo enviado con éxito mediante EmailJS a:", correo);
                        res.json({
                            message: "Correo enviado. Revisa tu bandeja de entrada o spam."
                        });

                    } catch (mailError) {
                        console.error("❌ Error al enviar correo con EmailJS:", mailError);
                        res.status(500).json({
                            message: "Error al procesar el envío de correo."
                        });
                    }
                }
            );
        }
    );
});

// ==========================================
// RESTABLECER CONTRASEÑA
// ==========================================
app.post("/api/restablecer-password", (req, res) => {
    const { token, password } = req.body;

    if (!token || !password) {
        return res.status(400).json({
            message: "Faltan datos obligatorios"
        });
    }

    db.query(
        `SELECT id FROM usuarios
         WHERE reset_token = ? AND reset_expiracion > NOW()`,
        [token],
        async (err, results) => {
            if (err) {
                console.error(err);
                return res.status(500).json({
                    message: "Error en el servidor"
                });
            }

            if (results.length === 0) {
                return res.status(400).json({
                    message: "El enlace es inválido o ya expiró"
                });
            }

            try {
                const hashedPassword = await bcrypt.hash(password, 10);

                db.query(
                    `UPDATE usuarios
                     SET password = ?, reset_token = NULL,
                         reset_expiracion = NULL
                     WHERE id = ?`,
                    [hashedPassword, results[0].id],
                    (errUpdate) => {
                        if (errUpdate) {
                            console.error(errUpdate);
                            return res.status(500).json({
                                message: "Error al actualizar la contraseña"
                            });
                        }

                        res.json({
                            message: "Contraseña actualizada correctamente"
                        });
                    }
                );
            } catch (error) {
                console.error(error);
                res.status(500).json({
                    message: "Error al procesar el cifrado"
                });
            }
        }
    );
});

// ==========================================
// EDITAR MOVIMIENTO
// ==========================================
app.put("/api/lista-gastos/:id", verificarToken, (req, res) => {
    const movimientoId = req.params.id;
    const usuarioId = req.user.id;
    const { categoria, monto, fecha } = req.body;
    const montoNum = Number(monto);

    if (
        !categoria ||
        !Number.isFinite(montoNum) ||
        montoNum <= 0 ||
        !fecha
    ) {
        return res.status(400).json({
            message: "Datos del movimiento inválidos"
        });
    }

    db.query(
        `UPDATE movimientos
         SET categoria = ?, monto = ?, fecha = ?
         WHERE id = ? AND usuario_id = ?`,
        [categoria, montoNum, fecha, movimientoId, usuarioId],
        (err, resultado) => {
            if (err) {
                console.error(err);
                return res.status(500).json({
                    message: "Error al actualizar movimiento"
                });
            }

            if (resultado.affectedRows === 0) {
                return res.status(404).json({
                    message: "Movimiento no encontrado"
                });
            }

            res.json({
                message: "Movimiento actualizado con éxito"
            });
        }
    );
});

// ==========================================
// ELIMINAR MOVIMIENTO
// ==========================================
app.delete("/api/lista-gastos/:id", verificarToken, (req, res) => {
    const movimientoId = req.params.id;
    const usuarioId = req.user.id;

    db.query(
        "DELETE FROM movimientos WHERE id = ? AND usuario_id = ?",
        [movimientoId, usuarioId],
        (err, resultado) => {
            if (err) {
                console.error(err);
                return res.status(500).json({
                    message: "Error al borrar movimiento"
                });
            }

            if (resultado.affectedRows === 0) {
                return res.status(404).json({
                    message: "Movimiento no encontrado"
                });
            }

            res.json({
                message: "Movimiento eliminado con éxito"
            });
        }
    );
});

// ==========================================
// ELIMINAR CUENTA
// ==========================================
app.delete("/api/cuenta", verificarToken, (req, res) => {
    const usuarioId = req.user.id;

    db.query(
        "DELETE FROM movimientos WHERE usuario_id = ?",
        [usuarioId],
        (err) => {
            if (err) {
                console.error(err);
                return res.status(500).json({
                    message: "Error al limpiar el historial"
                });
            }

            db.query(
                "DELETE FROM metas WHERE usuario_id = ?",
                [usuarioId],
                (errMetas) => {
                    if (errMetas) {
                        console.error(errMetas);
                        return res.status(500).json({
                            message: "Error al eliminar las metas"
                        });
                    }

                    db.query(
                        "DELETE FROM usuarios WHERE id = ?",
                        [usuarioId],
                        (errUsuario) => {
                            if (errUsuario) {
                                console.error(errUsuario);
                                return res.status(500).json({
                                    message: "Error al eliminar el usuario"
                                });
                            }

                            res.json({
                                message: "Cuenta eliminada correctamente"
                            });
                        }
                    );
                }
            );
        }
    );
});

// ==========================================
// SEMÁFORO FINANCIERO Y GASOLINA (Tiempo real + Respaldo actualizado)
// ==========================================
app.get("/api/gasolina", verificarToken, async (req, res) => {
    const respaldo = { regular: 23.69, premium: 28.58, diesel: 26.98 };

    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);

        const response = await fetch("https://petrointelligence.com/api/api_precios.html?consulta=nac", {
            signal: controller.signal
        });
        clearTimeout(timeout);

        if (!response.ok) {
            console.warn("PetroIntelligence respondió con estado:", response.status);
            return res.json(respaldo);
        }

        const html = await response.text();
        const limpio = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

        const reg = limpio.match(/Regular[^0-9]*([0-9]{1,2}\.[0-9]{2,3})/i);
        const prem = limpio.match(/Premium[^0-9]*([0-9]{1,2}\.[0-9]{2,3})/i);
        const dies = limpio.match(/Di[eé]sel[^0-9]*([0-9]{1,2}\.[0-9]{2,3})/i);

        const montosLitro = [...limpio.matchAll(/\$\s*\/\s*litro\s*([0-9]{1,2}\.[0-9]{2,3})/gi)].map(m => parseFloat(m[1]));

        res.json({
            regular: reg ? parseFloat(reg[1]) : (montosLitro[0] ?? respaldo.regular),
            premium: prem ? parseFloat(prem[1]) : (montosLitro[1] ?? respaldo.premium),
            diesel: dies ? parseFloat(dies[1]) : (montosLitro[2] ?? respaldo.diesel)
        });
    } catch (error) {
        console.warn("Error al obtener precios de gasolina, usando respaldo:", error.message);
        res.json(respaldo);
    }
});

app.get("/api/semaforo-economico", verificarToken, async (req, res) => {
    const inflacionActual = "3.96";
    const salarioMinimoActual = "315.04";
    const dolarRespaldo = 19.53;

    const respaldoEco = {
        success: true,
        dolar: dolarRespaldo.toFixed(2),
        venta: dolarRespaldo,
        compra: 19.45,
        fix: dolarRespaldo,
        fechaActualizacion: null,
        gasolina: "23.69",
        inflacion: inflacionActual,
        salarioMinimo: salarioMinimoActual,
        salario_minimo: salarioMinimoActual
    };

    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);

        const response = await fetch("https://mx.dolarapi.com/v1/cotizaciones/usd", {
            signal: controller.signal
        });
        clearTimeout(timeout);

        if (!response.ok) {
            throw new Error(`DolarApi HTTP ${response.status}`);
        }

        const data = await response.json();
        const candidato = data?.venta ?? data?.compra ?? data?.fix;
        const mxn = Number(candidato);

        if (!Number.isFinite(mxn) || mxn <= 0) {
            throw new Error("Respuesta de DolarApi sin cotización válida");
        }

        return res.json({
            success: true,
            dolar: mxn.toFixed(2),
            venta: data.venta ?? mxn,
            compra: data.compra ?? null,
            fix: data.fix ?? null,
            fechaActualizacion: data.fechaActualizacion ?? null,
            gasolina: "23.69",
            inflacion: inflacionActual,
            salarioMinimo: salarioMinimoActual,
            salario_minimo: salarioMinimoActual
        });
    } catch (error) {
        console.warn("DolarApi no disponible en /api/semaforo-economico, intentando respaldo:", error.message);
    }

    try {
        const API_KEY = process.env.FASTFOREX_API_KEY;
        if (!API_KEY) {
            return res.json(respaldoEco);
        }

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        const url = `https://api.fastforex.io/fetch-one?from=USD&to=MXN&api_key=${API_KEY}`;
        const response = await fetch(url, { signal: controller.signal });
        clearTimeout(timeout);

        if (!response.ok) {
            throw new Error(`FastForex HTTP ${response.status}`);
        }

        const data = await response.json();
        const mxn = data && data.result ? Number(data.result.MXN) : NaN;

        if (!Number.isFinite(mxn) || mxn <= 0) {
            throw new Error("Respuesta de FastForex sin MXN válido");
        }

        return res.json({
            success: true,
            dolar: mxn.toFixed(2),
            venta: mxn,
            compra: null,
            fix: null,
            fechaActualizacion: new Date().toISOString(),
            gasolina: "23.69",
            inflacion: inflacionActual,
            salarioMinimo: salarioMinimoActual,
            salario_minimo: salarioMinimoActual
        });
    } catch (error) {
        console.warn("Error en respaldo de /api/semaforo-economico:", error.message);
        return res.json(respaldoEco);
    }
});

// ==========================================
// METAS DE AHORRO
// ==========================================
app.get("/api/metas", verificarToken, (req, res) => {
    const usuarioId = req.user.id;

    db.query(
        "SELECT * FROM metas WHERE usuario_id = ? ORDER BY id DESC",
        [usuarioId],
        (err, resultados) => {
            if (err) {
                console.error(err);
                return res.status(500).json({
                    error: "Error al obtener metas"
                });
            }

            res.json(resultados);
        }
    );
});

app.post("/api/metas", verificarToken, (req, res) => {
    const usuarioId = req.user.id;
    const {
        nombre,
        monto_target,
        fecha_limite,
        frecuencia,
        dia_pago,
        cuota
    } = req.body;

    const objetivo = Number(monto_target);
    const cuotaNum = Number(cuota);

    if (
        !nombre ||
        !Number.isFinite(objetivo) ||
        objetivo <= 0 ||
        !fecha_limite ||
        !frecuencia ||
        !Number.isFinite(cuotaNum) ||
        cuotaNum <= 0
    ) {
        return res.status(400).json({
            error: "Completa los datos de la meta correctamente"
        });
    }

    const sql = `
        INSERT INTO metas
        (usuario_id, nombre, monto_target, monto_ahorrado,
         fecha_limite, frecuencia, dia_pago, cuota)
        VALUES (?, ?, ?, 0.00, ?, ?, ?, ?)
    `;

    db.query(
        sql,
        [
            usuarioId,
            nombre.trim(),
            objetivo,
            fecha_limite,
            frecuencia,
            dia_pago || "General",
            cuotaNum
        ],
        (err, resultado) => {
            if (err) {
                console.error(err);
                return res.status(500).json({
                    error: "Error al guardar la meta"
                });
            }

            res.status(201).json({
                mensaje: "Meta creada exitosamente",
                id: resultado.insertId
            });
        }
    );
});

app.put("/api/metas/:id", verificarToken, (req, res) => {
    const usuarioId = req.user.id;
    const metaId = req.params.id;

    const {
        nombre,
        monto_target,
        fecha_limite,
        frecuencia,
        dia_pago,
        cuota
    } = req.body;

    const objetivo = Number(monto_target);
    const cuotaNum = Number(cuota);

    if (
        !nombre ||
        !Number.isFinite(objetivo) ||
        objetivo <= 0 ||
        !fecha_limite ||
        !frecuencia ||
        !Number.isFinite(cuotaNum) ||
        cuotaNum <= 0
    ) {
        return res.status(400).json({
            error: "Completa los datos de la meta correctamente"
        });
    }

    db.query(
        `UPDATE metas
         SET nombre = ?, monto_target = ?, fecha_limite = ?,
             frecuencia = ?, dia_pago = ?, cuota = ?
         WHERE id = ? AND usuario_id = ?`,
        [
            nombre.trim(),
            objetivo,
            fecha_limite,
            frecuencia,
            dia_pago || "General",
            cuotaNum,
            metaId,
            usuarioId
        ],
        (err, resultado) => {
            if (err) {
                console.error(err);
                return res.status(500).json({
                    error: "Error al actualizar la meta"
                });
            }

            if (resultado.affectedRows === 0) {
                return res.status(404).json({
                    error: "No se encontró la meta"
                });
            }

            res.json({
                mensaje: "Meta actualizada exitosamente"
            });
        }
    );
});

app.delete("/api/metas/:id", verificarToken, (req, res) => {
    const usuarioId = req.user.id;
    const metaId = req.params.id;
    const devolverSaldo = req.body && req.body.devolverSaldo === true;

    db.query(
        "SELECT nombre, monto_ahorrado FROM metas WHERE id = ? AND usuario_id = ?",
        [metaId, usuarioId],
        (errSelect, metas) => {
            if (errSelect) return res.status(500).json({ error: "Error al consultar la meta" });
            if (metas.length === 0) return res.status(404).json({ error: "Meta no encontrada." });

            const meta = metas[0];
            const ahorro = Math.max(0, Number(meta.monto_ahorrado) || 0);
            
            const categoriaNueva = `Ahorro / Meta: ${meta.nombre} [meta_id:${metaId}]`;
            const categoriaAnterior = `Ahorro / Meta: ${meta.nombre}`;

            db.query(
                "DELETE FROM metas WHERE id = ? AND usuario_id = ?",
                [metaId, usuarioId],
                (errEliminar, resultado) => {
                    if (errEliminar) return res.status(500).json({ error: "No se pudo eliminar la meta" });
                    if (resultado.affectedRows === 0) return res.status(400).json({ error: "La meta ya fue eliminada" });

                    db.query(
                        "DELETE FROM movimientos WHERE usuario_id = ? AND (categoria = ? OR categoria = ?)",
                        [usuarioId, categoriaNueva, categoriaAnterior],
                        (errMov) => {
                            if (errMov) console.error("Error al limpiar movimientos", errMov);

                            if (devolverSaldo) {
                                res.json({ mensaje: "Meta eliminada y dinero devuelto visualmente", devuelto: ahorro });
                            } else {
                                if (ahorro > 0) {
                                    db.query(
                                        "UPDATE usuarios SET saldo = COALESCE(saldo, 0) - ? WHERE id = ?",
                                        [ahorro, usuarioId],
                                        (errSaldo) => {
                                            if (errSaldo) console.error("Error al ajustar saldo:", errSaldo);
                                            res.json({ mensaje: "Meta eliminada sin devolver saldo", devuelto: 0 });
                                        }
                                    );
                                } else {
                                    res.json({ mensaje: "Meta eliminada sin devolver saldo", devuelto: 0 });
                                }
                            }
                        }
                    );
                }
            );
        }
    );
});

app.post("/api/metas/:id/abonar", verificarToken, abonarMetaLogica);
app.put("/api/metas/:id/abonar", verificarToken, abonarMetaLogica);

function abonarMetaLogica(req, res) {
    const usuarioId = req.user.id;
    const metaId = req.params.id;
    const solicitado = Number(
        req.body.monto ?? req.body.montoAbono
    );

    if (!Number.isFinite(solicitado) || solicitado <= 0) {
        return res.status(400).json({
            error: "Monto de abono inválido"
        });
    }

    db.query(
        `SELECT nombre, monto_target, monto_ahorrado
         FROM metas
         WHERE id = ? AND usuario_id = ?`,
        [metaId, usuarioId],
        (err, resultados) => {
            if (err) {
                console.error(err);
                return res.status(500).json({
                    error: "Error al consultar la meta"
                });
            }

            if (resultados.length === 0) {
                return res.status(404).json({
                    error: "No se encontró la meta"
                });
            }

            const meta = resultados[0];
            const ahorroActual = Number(meta.monto_ahorrado) || 0;
            const objetivo = Number(meta.monto_target) || 0;

            const abono = Math.min(
                solicitado,
                Math.max(0, objetivo - ahorroActual)
            );

            if (abono <= 0) {
                return res.status(400).json({
                    error: "La meta ya alcanzó su objetivo"
                });
            }

            const nuevoAhorro = Math.min(objetivo, ahorroActual + abono);
            const metaCompletada = objetivo > 0 && nuevoAhorro >= objetivo;

            db.query(
                `UPDATE metas
                 SET monto_ahorrado = LEAST(monto_target, monto_ahorrado + ?)
                 WHERE id = ? AND usuario_id = ?`,
                [abono, metaId, usuarioId],
                (errActualizar) => {
                    if (errActualizar) {
                        console.error(errActualizar);
                        return res.status(500).json({
                            error: "Error al abonar a la meta"
                        });
                    }

                    const fechaHoy = formatearFechaLocal(new Date());
                    const categoria = `Ahorro / Meta: ${meta.nombre}`;

                    db.query(
                        `INSERT INTO movimientos
                         (usuario_id, tipo, categoria, monto, fecha)
                         VALUES (?, 'Gasto', ?, ?, ?)`,
                        [usuarioId, categoria, abono, fechaHoy],
                        (errMovimiento) => {
                            if (errMovimiento) {
                                console.error(errMovimiento);
                                return db.query(
                                    `UPDATE metas
                                     SET monto_ahorrado = ?
                                     WHERE id = ? AND usuario_id = ?`,
                                    [ahorroActual, metaId, usuarioId],
                                    () => {
                                        res.status(500).json({
                                            error: "No se pudo registrar el movimiento del abono"
                                        });
                                    }
                                );
                            }

                            if (metaCompletada) {
                                const tituloFelicitacion = "🎉 ¡Felicidades! Meta cumplida";
                                const mensajeFelicitacion = `¡Lograste completar tu meta "${meta.nombre}"! Crea nuevos ahorros para seguir creciendo y desbloquea nuevos avatares en tu sección de recompensas.`;
                                db.query(
                                    `INSERT INTO notificaciones (usuario_id, titulo, mensaje, leida) VALUES (?, ?, ?, 0)`,
                                    [usuarioId, tituloFelicitacion, mensajeFelicitacion],
                                    (errNotifMeta) => {
                                        if (errNotifMeta) {
                                            console.error("Error al guardar notificación de meta cumplida:", errNotifMeta);
                                        }
                                    }
                                );
                            }

                            res.json({
                                mensaje: "Abono registrado correctamente",
                                montoAbonado: abono,
                                metaCompletada
                            });
                        }
                    );
                }
            );
        }
    );
}

// ==========================================
// RUTAS DE ADMINISTRACIÓN (Panel Admin Pro - Con Racha Sincronizada)
// ==========================================
app.get("/api/admin/usuarios", verificarToken, (req, res) => {
    db.query("SELECT rol FROM usuarios WHERE id = ?", [req.user.id], (err, results) => {
        if (err || results.length === 0 || results[0].rol !== 'admin') {
            return res.status(403).json({ error: "Acceso denegado. Se requieren privilegios de administrador." });
        }

        const buscar = req.query.buscar ? `%${req.query.buscar}%` : '%%';

        const sql = `
            SELECT u.id, u.nombre, u.correo, 
                   COALESCE(u.saldo, 0) AS saldo, 
                   u.rol, 
                   COALESCE(u.racha_dias, 0) AS racha_dias,
                   (SELECT COUNT(*) FROM metas m WHERE m.usuario_id = u.id) AS total_metas
            FROM usuarios u
            WHERE u.nombre LIKE ? OR u.correo LIKE ?
        `;

        db.query(sql, [buscar, buscar], (errUsers, usuarios) => {
            if (errUsers) {
                console.error("❌ Error SQL en admin usuarios:", errUsers);
                return res.status(500).json({ error: "Error al obtener lista de usuarios", detalle: errUsers.message });
            }
            res.json(usuarios);
        });
    });
});

// ==========================================
// DETALLE DE USUARIO PARA ADMIN (Con cálculo exacto de racha y movimientos propios)
// ==========================================
app.get("/api/admin/usuarios/:id/detalle", verificarToken, (req, res) => {
    const adminId = req.user.id;
    const usuarioId = req.params.id;

    db.query("SELECT rol FROM usuarios WHERE id = ?", [adminId], (err, results) => {
        if (err || results.length === 0 || results[0].rol !== 'admin') {
            return res.status(403).json({ error: "Acceso denegado." });
        }

        db.query('SELECT fecha FROM movimientos WHERE usuario_id = ? ORDER BY fecha DESC', [usuarioId], (errMov, movs) => {
            if (errMov) {
                console.error("Error al consultar movimientos para racha en admin:", errMov);
            }

            const diasRachaCalculada = errMov ? 0 : calcularRachaConsecutiva(movs);

            db.query('UPDATE usuarios SET racha_dias = ? WHERE id = ?', [diasRachaCalculada, usuarioId]);

            db.query("SELECT id, nombre, correo, rol, saldo FROM usuarios WHERE id = ?", [usuarioId], (errUser, userRes) => {
                if (errUser || userRes.length === 0) return res.status(404).json({ error: "Usuario no encontrado" });
                const usuario = userRes[0];
                usuario.racha_dias = diasRachaCalculada;

                db.query("SELECT COUNT(*) AS totalMetas FROM metas WHERE usuario_id = ?", [usuarioId], (errMeta, metaRes) => {
                    db.query("SELECT COUNT(*) AS totalMovimientos, SUM(CASE WHEN tipo = 'Gasto' THEN monto ELSE 0 END) AS sumaGastos FROM movimientos WHERE usuario_id = ?", [usuarioId], (errMovsCount, movRes) => {
                        res.json({
                            usuario: usuario,
                            movimientos: movs || [],
                            estadisticas: {
                                totalMetas: metaRes[0]?.totalMetas || 0,
                                totalMovimientos: movRes[0]?.totalMovimientos || 0,
                                sumaGastos: movRes[0]?.sumaGastos || 0
                            }
                        });
                    });
                });
            });
        });
    });
});

app.put("/api/admin/usuarios/:id", verificarToken, (req, res) => {
    const adminId = req.user.id;
    const usuarioEditarId = req.params.id;
    const { nombre, correo, saldo, rol } = req.body;

    db.query("SELECT rol FROM usuarios WHERE id = ?", [adminId], (err, results) => {
        if (err || results.length === 0 || results[0].rol !== 'admin') {
            return res.status(403).json({ error: "Acceso denegado. Se requieren privilegios de administrador." });
        }

        if (!nombre || !correo || saldo === undefined || !rol) {
            return res.status(400).json({ error: "Faltan datos obligatorios para la actualización." });
        }

        const query = `
            UPDATE usuarios 
            SET nombre = ?, correo = ?, saldo = ?, rol = ? 
            WHERE id = ? 
        `;

        db.query(query, [nombre, correo, saldo, rol, usuarioEditarId], (updateErr, updateResult) => {
            if (updateErr) {
                console.error("Error al actualizar usuario en BD:", updateErr);
                return res.status(500).json({ error: "Error al actualizar la base de datos." });
            }
            
            if (updateResult.affectedRows === 0) {
                return res.status(404).json({ error: "Usuario no encontrado en la base de datos." });
            }

            res.json({ mensaje: "Perfil actualizado con éxito." });
        });
    });
});

app.post("/api/admin/usuarios/:id/notificar", verificarToken, (req, res) => {
    const adminId = req.user.id;
    const usuarioDestinoId = req.params.id;
    const { titulo, mensaje } = req.body;

    db.query("SELECT rol FROM usuarios WHERE id = ?", [adminId], (err, results) => {
        if (err || results.length === 0 || results[0].rol !== 'admin') {
            return res.status(403).json({ error: "Acceso denegado." });
        }

        if (!titulo || !mensaje) {
            return res.status(400).json({ error: "El título y el mensaje son obligatorios." });
        }

        const sql = `INSERT INTO notificaciones (usuario_id, titulo, mensaje, leida) VALUES (?, ?, ?, 0)`;
        
        db.query(sql, [usuarioDestinoId, titulo, mensaje], (errNotif) => {
            if (errNotif) {
                console.error("Error al registrar notificación desde admin:", errNotif);
                return res.status(500).json({ error: "Error al registrar la notificación en la base de datos." });
            }

            res.json({ mensaje: "Notificación enviada correctamente al usuario." });
        });
    });
});

app.delete("/api/admin/usuarios/:id", verificarToken, (req, res) => {
    const adminId = req.user.id;
    const usuarioEliminarId = req.params.id;

    db.query("SELECT rol FROM usuarios WHERE id = ?", [adminId], (err, results) => {
        if (err || results.length === 0 || results[0].rol !== 'admin') {
            return res.status(403).json({ error: "Acceso denegado." });
        }

        db.query("DELETE FROM movimientos WHERE usuario_id = ?", [usuarioEliminarId], (errMov) => {
            if (errMov) return res.status(500).json({ error: "Error al borrar movimientos" });

            db.query("DELETE FROM metas WHERE usuario_id = ?", [usuarioEliminarId], (errMetas) => {
                if (errMetas) return res.status(500).json({ error: "Error al borrar metas" });

                db.query("DELETE FROM notificaciones WHERE usuario_id = ?", [usuarioEliminarId], () => {
                    db.query("DELETE FROM usuarios WHERE id = ?", [usuarioEliminarId], (errUsr) => {
                        if (errUsr) return res.status(500).json({ error: "Error al eliminar usuario" });

                        res.json({ mensaje: "Usuario eliminado correctamente por el administrador" });
                    });
                });
            });
        });
    });
});

app.post("/api/admin/crear-subadmin", verificarToken, (req, res) => {
    const adminId = req.user.id;
    const { nombre, correo, password } = req.body;

    db.query("SELECT rol FROM usuarios WHERE id = ?", [adminId], async (err, results) => {
        if (err || results.length === 0 || results[0].rol !== 'admin') {
            return res.status(403).json({ error: "Acceso denegado. Se requieren privilegios de administrador." });
        }

        if (!nombre || !correo || !password) {
            return res.status(400).json({ error: "Todos los campos son obligatorios." });
        }

        const correoLimpio = correo.trim().toLowerCase();

        db.query("SELECT id FROM usuarios WHERE correo = ?", [correoLimpio], async (errValidacion, resValidacion) => {
            if (errValidacion) {
                console.error(errValidacion);
                return res.status(500).json({ error: "Error en el servidor al verificar el correo." });
            }

            if (resValidacion.length > 0) {
                return res.status(400).json({ error: "El correo ya está registrado en el sistema." });
            }

            try {
                const hashedPassword = await bcrypt.hash(password, 10);
                const sqlInsert = `
                    INSERT INTO usuarios (nombre, correo, password, saldo, rol)
                    VALUES (?, ?, ?, 0, 'admin')
                `;

                db.query(sqlInsert, [nombre, correoLimpio, hashedPassword], (errInsert) => {
                    if (errInsert) {
                        console.error(errInsert);
                        return res.status(500).json({ error: "Error al guardar el administrador en la base de datos." });
                    }

                    res.status(201).json({ message: "Sub-administrador creado correctamente." });
                });
            } catch (hashError) {
                console.error(hashError);
                res.status(500).json({ error: "Error al procesar la seguridad de la contraseña." });
            }
        });
    });
});

app.get("/api/admin/estadisticas", verificarToken, (req, res) => {
    db.query("SELECT rol FROM usuarios WHERE id = ?", [req.user.id], (err, results) => {
        if (err || results.length === 0 || results[0].rol !== 'admin') {
            return res.status(403).json({ error: "Acceso denegado." });
        }

        db.query("SELECT racha_dias, COUNT(*) as cantidad FROM usuarios GROUP BY racha_dias", (errRachas, rachasData) => {
            if (errRachas) return res.status(500).json({ error: "Error al calcular rachas" });

            db.query("SELECT categoria, COUNT(*) as total FROM movimientos GROUP BY categoria ORDER BY total DESC LIMIT 5", (errMov, movData) => {
                if (errMov) return res.status(500).json({ error: "Error al calcular movimientos" });

                res.json({
                    distribucionRachas: rachasData,
                    usoMovimientos: movData
                });
            });
        });
    });
});

// ==========================================
// MÓDULO DE NOTIFICACIONES
// ==========================================
app.post('/api/save-subscription', (req, res) => {
  const { userId, subscription } = req.body;
  const subscriptionJson = JSON.stringify(subscription);

  const query = `
    INSERT INTO suscripciones_push (user_id, subscription_data) 
    VALUES (?, ?) 
    ON DUPLICATE KEY UPDATE subscription_data = ?
  `;

  db.query(query, [userId, subscriptionJson, subscriptionJson], (err) => {
    if (err) {
      console.error('Error al guardar suscripción:', err);
      return res.status(500).json({ error: 'Error interno del servidor' });
    }
    res.status(201).json({ message: 'Suscripción guardada con éxito.' });
  });
});

app.get('/api/get-current-user', verificarToken, (req, res) => {
    res.json({ userId: req.user.id });
});

app.get('/api/notificaciones', verificarToken, (req, res) => {
  const usuarioId = req.user.id;
  
  const query = `
    SELECT id, titulo, mensaje, leida, fecha 
    FROM notificaciones 
    WHERE usuario_id = ? 
    ORDER BY id DESC 
    LIMIT 20
  `;

  db.query(query, [usuarioId], (err, results) => {
    if (err) {
        console.error('Error al consultar notificaciones:', err);
        return res.status(500).json({ error: 'Error al consultar historial' });
    }
    
    const resultadosSeguros = results.map(notif => ({
        ...notif,
        leida: notif.leida || 0,
        fecha: notif.fecha || new Date()
    }));

    res.json(resultadosSeguros);
  });
});

app.put('/api/notificaciones/:id/leida', verificarToken, (req, res) => {
  const usuarioId = req.user.id;
  const notifId = req.params.id;

  const query = `UPDATE notificaciones SET leida = 1 WHERE id = ? AND usuario_id = ?`;

  db.query(query, [notifId, usuarioId], (err) => {
    if (err) return res.status(500).json({ error: 'Error al actualizar' });
    res.json({ success: true, message: 'Notificación marcada como leída.' });
  });
});

app.put('/api/notificaciones/marcar-leidas', verificarToken, (req, res) => {
  const usuarioId = req.user.id;
  const query = `UPDATE notificaciones SET leida = 1 WHERE usuario_id = ?`;

  db.query(query, [usuarioId], (err) => {
    if (err) return res.status(500).json({ error: 'Error al actualizar' });
    res.json({ success: true, message: 'Notificaciones marcadas como leídas.' });
  });
});

app.delete('/api/notificaciones/:id', verificarToken, (req, res) => {
  const usuarioId = req.user.id;
  const notifId = req.params.id;

  const query = `DELETE FROM notificaciones WHERE id = ? AND usuario_id = ?`;

  db.query(query, [notifId, usuarioId], (err, resultado) => {
    if (err) return res.status(500).json({ error: 'Error al eliminar' });
    if (resultado.affectedRows === 0) return res.status(404).json({ error: 'Notificación no encontrada' });
    res.json({ success: true, message: 'Notificación eliminada correctamente.' });
  });
});

function verificarYEnviarAbonosHoy() {
  const diasSemana = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  const hoyDate = new Date();
  const hoyEnEspañol = diasSemana[hoyDate.getDay()];
  const hoyStr = formatearFechaLocal(hoyDate);

  const query = `
    SELECT usuario_id, nombre AS nombre_meta 
    FROM metas 
    WHERE dia_pago = ?
      AND frecuencia = 'Semanal'
      AND COALESCE(monto_ahorrado, 0) < monto_target
      AND (fecha_limite IS NULL OR fecha_limite >= ?)
  `;

  db.query(query, [hoyEnEspañol, hoyStr], (err, results) => {
    if (err) return console.error('Error en consulta de metas automáticas:', err);

    results.forEach(row => {
      const tituloAlerta = '⏰ Día de Abono ConSiente';
      const mensajeAlerta = `¡Hola! Hoy es tu día programado para aportar a tu meta: "${row.nombre_meta}". ¡Haz clic para abonar!`;

      const sqlHistorial = `INSERT INTO notificaciones (usuario_id, titulo, mensaje, leida) VALUES (?, ?, ?, 0)`;
      db.query(sqlHistorial, [row.usuario_id, tituloAlerta, mensajeAlerta], (errHistorial) => {
        if (errHistorial) console.error('Error al guardar notificación automática:', errHistorial);
      });
    });
  });
}

setInterval(verificarYEnviarAbonosHoy, 1000 * 60 * 60 * 24); 
setTimeout(verificarYEnviarAbonosHoy, 5000); 

// ==========================================
// OBTENER MISIONES PARA LA VISTA DE RACHA
// ==========================================
app.get("/api/misiones", verificarToken, (req, res) => {
    db.query("SELECT * FROM misiones ORDER BY id ASC", (err, resultados) => {
        if (err) {
            console.error("Error al obtener misiones:", err);
            return res.status(500).json({ error: "Error al obtener las misiones" });
        }
        res.json(resultados);
    });
});

// ==========================================
// MISIONES Y PREMIOS
// ==========================================
app.post("/api/admin/misiones", verificarToken, upload.fields([{ name: 'archivoGris', maxCount: 1 }, { name: 'archivoColor', maxCount: 1 }]), (req, res) => {
    const { titulo, recompensa, descripcion, tipo_condicion, cantidad_objetivo } = req.body;
    
    db.query("SELECT rol FROM usuarios WHERE id = ?", [req.user.id], (err, results) => {
        if (err || results.length === 0 || results[0].rol !== 'admin') {
            return res.status(403).json({ error: "Acceso denegado." });
        }

        if (!titulo || !recompensa) {
            return res.status(400).json({ error: "Título y recompensa son obligatorios." });
        }

        let rutaGris = req.files && req.files['archivoGris'] ? `/imagenes/perfiles/${req.files['archivoGris'][0].filename}` : '';
        let rutaColor = req.files && req.files['archivoColor'] ? `/imagenes/perfiles/${req.files['archivoColor'][0].filename}` : '';

        const sql = `
            INSERT INTO misiones 
            (titulo, recompensa, descripcion, imagen_gris, imagen_color, tipo_condicion, cantidad_objetivo) 
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `;
        
        db.query(sql, [titulo, recompensa, descripcion, rutaGris, rutaColor, tipo_condicion || 'racha', cantidad_objetivo || 1], (errInsert) => {
            if (errInsert) {
                console.error("Error al guardar misión:", errInsert);
                return res.status(500).json({ error: "Error al guardar la misión en la base de datos." });
            }
            res.status(201).json({ mensaje: "Misión, iconos y requisitos guardados con éxito." });
        });
    });
});

app.put("/api/admin/misiones/:id", verificarToken, upload.fields([{ name: 'archivoGris', maxCount: 1 }, { name: 'archivoColor', maxCount: 1 }]), (req, res) => {
    const misionId = req.params.id;
    const { titulo, recompensa, descripcion, tipo_condicion, cantidad_objetivo } = req.body;

    db.query("SELECT rol FROM usuarios WHERE id = ?", [req.user.id], (err, results) => {
        if (err || results.length === 0 || results[0].rol !== 'admin') {
            return res.status(403).json({ error: "Acceso denegado." });
        }

        db.query("SELECT imagen_gris, imagen_color FROM misiones WHERE id = ?", [misionId], (errSelect, misRes) => {
            if (errSelect || misRes.length === 0) {
                return res.status(404).json({ error: "Misión no encontrada." });
            }

            let rutaGris = req.files && req.files['archivoGris'] ? `/imagenes/perfiles/${req.files['archivoGris'][0].filename}` : misRes[0].imagen_gris;
            let rutaColor = req.files && req.files['archivoColor'] ? `/imagenes/perfiles/${req.files['archivoColor'][0].filename}` : misRes[0].imagen_color;

            const sql = `
                UPDATE misiones 
                SET titulo = ?, recompensa = ?, descripcion = ?, imagen_gris = ?, imagen_color = ?, tipo_condicion = ?, cantidad_objetivo = ?
                WHERE id = ?
            `;

            db.query(sql, [titulo, recompensa, descripcion, rutaGris, rutaColor, tipo_condicion || 'racha', cantidad_objetivo || 1, misionId], (errUpdate) => {
                if (errUpdate) {
                    console.error("Error al actualizar misión:", errUpdate);
                    return res.status(500).json({ error: "Error al actualizar la misión en la base de datos." });
                }
                res.json({ mensaje: "Misión actualizada correctamente." });
            });
        });
    });
});

app.delete("/api/admin/misiones/:id", verificarToken, (req, res) => {
    const misionId = req.params.id;

    db.query("SELECT rol FROM usuarios WHERE id = ?", [req.user.id], (err, results) => {
        if (err || results.length === 0 || results[0].rol !== 'admin') {
            return res.status(403).json({ error: "Acceso denegado." });
        }

        db.query("DELETE FROM misiones WHERE id = ?", [misionId], (errDel, resultado) => {
            if (errDel) {
                console.error("Error al eliminar misión:", errDel);
                return res.status(500).json({ error: "Error al eliminar la misión." });
            }

            if (resultado.affectedRows === 0) {
                return res.status(404).json({ error: "Misión no encontrada." });
            }

            res.json({ mensaje: "Misión eliminada correctamente." });
        });
    });
});

app.get("/api/admin/premios-reclamados", verificarToken, (req, res) => {
    db.query("SELECT rol FROM usuarios WHERE id = ?", [req.user.id], (err, results) => {
        if (err || results.length === 0 || results[0].rol !== 'admin') {
            return res.status(403).json({ error: "Acceso denegado." });
        }

        const sql = `
            SELECT p.id, u.nombre, u.correo, p.mision_titulo, p.premio_reclamado, 
                   DATE_FORMAT(p.fecha_reclamado, '%d/%m/%Y %H:%i') AS fecha
            FROM premios_reclamados p
            JOIN usuarios u ON p.usuario_id = u.id
            ORDER BY p.fecha_reclamado DESC
        `;
        db.query(sql, (errSelect, premios) => {
            if (errSelect) return res.status(500).json({ error: "Error al obtener historial." });
            res.json(premios);
        });
    });
});

// ==========================================
// ELIMINAR PREMIO RECLAMADO (CRUD Admin)
// ==========================================
app.delete("/api/admin/premios-reclamados/:id", verificarToken, (req, res) => {
    const adminId = req.user.id;
    const premioId = req.params.id;

    db.query("SELECT rol FROM usuarios WHERE id = ?", [adminId], (err, results) => {
        if (err || results.length === 0 || results[0].rol !== 'admin') {
            return res.status(403).json({ error: "Acceso denegado." });
        }

        db.query("DELETE FROM premios_reclamados WHERE id = ?", [premioId], (errDel, resultado) => {
            if (errDel) {
                console.error("Error al eliminar premio reclamado:", errDel);
                return res.status(500).json({ error: "Error al eliminar el registro." });
            }

            if (resultado.affectedRows === 0) {
                return res.status(404).json({ error: "Premio no encontrado." });
            }

            res.json({ mensaje: "Premio reclamado eliminado correctamente del historial." });
        });
    });
});

// ==========================================
// OBTENER PREMIOS RECLAMADOS DEL USUARIO ACTUAL
// ==========================================
app.get("/api/mis-premios", verificarToken, (req, res) => {
    const usuarioId = req.user.id;

    const sql = `
        SELECT mision_titulo, premio_reclamado, fecha_reclamado 
        FROM premios_reclamados 
        WHERE usuario_id = ?
    `;
    db.query(sql, [usuarioId], (err, premios) => {
        if (err) {
            console.error("Error al obtener premios del usuario:", err);
            return res.status(500).json({ error: "Error al obtener historial." });
        }
        res.json(premios);
    });
});

// ==========================================
// RECLAMAR PREMIO (Con validación anti-duplicados)
// ==========================================
app.post("/api/premios/reclamar", verificarToken, (req, res) => {
    const usuarioId = req.user.id;
    const { mision_titulo, premio_reclamado, iconoUrl } = req.body;

    if (!mision_titulo || !premio_reclamado) {
        return res.status(400).json({ error: "Faltan datos del premio." });
    }

    const sqlVerificar = `SELECT id FROM premios_reclamados WHERE usuario_id = ? AND (mision_titulo = ? OR premio_reclamado = ?)`;
    
    db.query(sqlVerificar, [usuarioId, mision_titulo, premio_reclamado], (errCheck, existentes) => {
        if (errCheck) {
            console.error("Error al verificar premio existente:", errCheck);
            return res.status(500).json({ error: "Error al validar el premio." });
        }

        if (existentes.length > 0) {
            if (iconoUrl) {
                db.query("UPDATE usuarios SET avatar = ? WHERE id = ?", [iconoUrl, usuarioId]);
            }
            return res.status(200).json({ mensaje: "El premio ya había sido registrado anteriormente." });
        }

        const sqlInsert = `INSERT INTO premios_reclamados (usuario_id, mision_titulo, premio_reclamado) VALUES (?, ?, ?)`;
        db.query(sqlInsert, [usuarioId, mision_titulo, premio_reclamado], (err) => {
            if (err) {
                console.error("Error al registrar el premio:", err);
                return res.status(500).json({ error: "Error al registrar el premio." });
            }

            if (iconoUrl) {
                db.query("UPDATE usuarios SET avatar = ? WHERE id = ?", [iconoUrl, usuarioId], (errAvatar) => {
                    if (errAvatar) console.error("Error al actualizar avatar por misión:", errAvatar);
                });
            }

            res.status(201).json({ mensaje: "¡Premio e icono desbloqueados y registrados con éxito!" });
        });
    });
});

// ==========================================
// INICIAR SERVIDOR
// ==========================================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Servidor corriendo en puerto ${PORT}`);
});
