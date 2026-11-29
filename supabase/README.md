# Servidor de cuentas de Apunte

Vive en un proyecto de Supabase (ver `src/lib/config.ts`). Todo lleva prefijo `apunte_` para no mezclarse con otras tablas del proyecto.

- `migrations/` — tablas, reglas de seguridad (RLS), funciones, cerrojo de registro y carpeta de fotos.
- `functions/apunte-account/` — función del servidor: crear cuenta con invitación, recuperar contraseña con el código de recuperación, renovar ese código y borrar la cuenta.

## Cómo está protegido
- **Cada cuenta ve solo lo suyo**: las notas y las fotos tienen reglas (RLS) que comparan el dueño con la sesión. Se probó con dos cuentas reales (no pueden leer, modificar, borrar ni crear nada en la cuenta de la otra).
- **Registro solo con invitación**: un cerrojo en la base de datos rechaza cualquier cuenta que no pase por la función del servidor, que valida el código.
- **Tablas internas cerradas** (invitaciones, perfiles, administradores, intentos, claves): ni siquiera se pueden leer desde la app; solo funciones del servidor.
- **Contraseñas**: las maneja Supabase Auth (bcrypt). El código de recuperación se guarda solo como hash SHA-256 y tiene ~100 bits; los intentos están limitados por hora.
- **Borrar cuenta** elimina notas, fotos y perfil.

## Administración
La primera cuenta (la que usa la invitación de dueño) es administradora y crea invitaciones desde Ajustes → Invitaciones. Cada invitación tiene un límite de usos y vence a los 30 días.

## Límites
Plan gratis de Supabase: 500 MB de base de datos y 1 GB de fotos en total (todas las cuentas), y el proyecto se pausa tras una semana sin uso. Cada nota admite hasta 1 MB de texto y cada foto 5 MB.
