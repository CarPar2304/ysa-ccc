import { Layout } from "@/components/Layout";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useUserRole } from "@/hooks/useUserRole";
import { useOperadorNiveles } from "@/hooks/useOperadorNiveles";
import { RoleRedirect } from "@/components/RoleRedirect";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Loader2, Send, Download, Archive } from "lucide-react";
import type { Database } from "@/integrations/supabase/types";
import { Button } from "@/components/ui/button";
import { NotificacionesModal } from "@/components/estudiantes/NotificacionesModal";
import { ExportAsistenciaModal } from "@/components/estudiantes/ExportAsistenciaModal";
import { useState } from "react";
import { ExportOptionsModal } from "@/components/candidatos/ExportOptionsModal";
import { Thumb } from "@/lib/imageUrl";
import type { CandidatoData } from "@/pages/Candidatos";
import { useToast } from "@/hooks/use-toast";
import { zipSync, strToU8 } from "fflate";


type NivelEmprendimiento = Database["public"]["Enums"]["nivel_emprendimiento"];

interface StudentProgress {
  user_id: string;
  nombres: string;
  apellidos: string;
  avatar_url: string | null;
  emprendimiento_nombre: string;
  progreso_porcentaje: number;
}

interface ModuleWithProgress {
  id: string;
  titulo: string;
  total_clases: number;
  progreso_promedio: number;
  estudiantes: StudentProgress[];
}

const Estudiantes = () => {
  const { isAdmin, isOperador, loading } = useUserRole();
  const { niveles: operadorNiveles, loading: nivelesLoading } = useOperadorNiveles();
  const [modalOpen, setModalOpen] = useState(false);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [asistenciaModalOpen, setAsistenciaModalOpen] = useState(false);
  const [downloadingModuloId, setDownloadingModuloId] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<string | null>(null);
  const { toast } = useToast();

  const handleDownloadModuloZip = async (moduloId: string, moduloTitulo: string) => {
    setDownloadingModuloId(moduloId);
    setDownloadProgress("Preparando…");
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const token = sessionData.session?.access_token;
      if (!token) throw new Error("Sesión expirada, vuelve a iniciar sesión");
      const SUPABASE_URL = "https://aqfpzlrpqszoxbjojavc.supabase.co";
      const ANON = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string;
      const resp = await fetch(`${SUPABASE_URL}/functions/v1/download-entregas-modulo`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          apikey: ANON,
        },
        body: JSON.stringify({ modulo_id: moduloId }),
      });
      if (!resp.ok) {
        const text = await resp.text();
        let msg = text;
        try { msg = JSON.parse(text).error || text; } catch {}
        throw new Error(msg || `HTTP ${resp.status}`);
      }
      const payload: { modulo: string; files: { name: string; url: string }[]; errores?: string[] } = await resp.json();
      const files = payload.files || [];
      if (files.length === 0) throw new Error("No hay archivos en las entregas de este módulo");

      // El ZIP se arma en el navegador: la Edge Function solo devuelve URLs
      // firmadas, porque generar el ZIP en el servidor excedía su límite de CPU
      // y producía archivos truncados/corruptos. Se divide en partes de ~1GB
      // porque el extractor nativo de Windows falla con ZIPs muy grandes y
      // así se limita también la memoria usada por el navegador.
      const PART_CAP = 1024 * 1024 * 1024;
      const MAX_FILE = 3.8 * 1024 * 1024 * 1024;
      const now = new Date();
      const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}.${String(now.getMinutes()).padStart(2, "0")}`;
      const baseZipName = `entregables-${moduloTitulo.replace(/[^\w\s-]/g, "").trim()} ${stamp}`;

      const failed: string[] = [...(payload.errores || [])];
      let done = 0;
      let includedTotal = 0;
      let partNum = 0;

      const saveZip = (entries: Record<string, [Uint8Array, { level: 0 }]>, isLast: boolean) => {
        partNum++;
        setDownloadProgress(`Comprimiendo${partNum > 1 || !isLast ? ` parte ${partNum}` : ""}…`);
        const zipped = zipSync(entries);
        const blob = new Blob([zipped], { type: "application/zip" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        const suffix = partNum > 1 || !isLast ? ` (parte ${partNum})` : "";
        a.href = url;
        a.download = `${baseZipName}${suffix}.zip`;
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        URL.revokeObjectURL(url);
      };

      let entries: Record<string, [Uint8Array, { level: 0 }]> = {};
      let partBytes = 0;
      let partCount = 0;

      const flushPart = (isLast: boolean) => {
        if (Object.keys(entries).length === 0) return;
        saveZip(entries, isLast);
        includedTotal += partCount;
        entries = {};
        partBytes = 0;
        partCount = 0;
      };

      for (let i = 0; i < files.length; i += 4) {
        const batch = files.slice(i, i + 4);
        const results = await Promise.all(batch.map(async (file) => {
          try {
            const r = await fetch(file.url);
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const data = new Uint8Array(await r.arrayBuffer());
            if (data.byteLength > MAX_FILE) throw new Error("archivo supera 4GB");
            return { name: file.name, data };
          } catch (err: any) {
            failed.push(`${file.name}: ${err.message}`);
            return null;
          }
        }));
        for (const r of results) {
          if (!r) continue;
          if (partBytes > 0 && partBytes + r.data.byteLength >= PART_CAP) flushPart(false);
          entries[r.name] = [r.data, { level: 0 }];
          partBytes += r.data.byteLength;
          partCount++;
          if (partBytes >= PART_CAP) flushPart(false);
        }
        done += batch.length;
        setDownloadProgress(`Descargando ${Math.min(done, files.length)}/${files.length}…`);
      }
      if (failed.length > 0 && (includedTotal > 0 || partCount > 0)) {
        entries[`${payload.modulo}/archivos-no-incluidos.txt`] = [
          strToU8(`Algunos archivos no pudieron incluirse:\n${failed.join("\n")}\n`),
          { level: 0 },
        ];
      }
      flushPart(true);

      if (includedTotal === 0) {
        throw new Error(`No se pudo descargar ningún archivo. ${failed.slice(0, 3).join("; ")}`);
      }
      toast({
        title: "Descarga lista",
        description: `${partNum === 1 ? "ZIP creado" : `${partNum} ZIPs creados`} con ${includedTotal} archivo${includedTotal === 1 ? "" : "s"}${failed.length ? ` (${failed.length} no incluidos, ver archivos-no-incluidos.txt)` : ""}`,
      });
    } catch (e: any) {
      toast({ title: "Error al descargar", description: e.message, variant: "destructive" });
    } finally {
      setDownloadingModuloId(null);
      setDownloadProgress(null);
    }
  };


  const hasAccess = isAdmin || isOperador;

  const allowedNiveles: NivelEmprendimiento[] = isAdmin
    ? ["Starter", "Growth", "Scale"]
    : (operadorNiveles as NivelEmprendimiento[]);

  const { data: modulosData, isLoading } = useQuery({
    queryKey: ["modulos-progreso", allowedNiveles],
    queryFn: async () => {
      // 1. Fetch all modules and classes in parallel
      const [{ data: modulos }, { data: allClases }] = await Promise.all([
        supabase.from("modulos").select("*").order("orden"),
        supabase.from("clases").select("id, modulo_id, cohorte"),
      ]);

      if (!modulos) return { Starter: [], Growth: [], Scale: [] };

      // Filter modules by allowed levels
      const filteredModulos = modulos.filter(m => m.nivel && allowedNiveles.includes(m.nivel));
      const moduloIds = filteredModulos.map(m => m.id);

      // Group classes by module, keeping cohorte info
      type ClaseInfo = { id: string; cohorte: number[] | null };
      const clasesByModulo: Record<string, ClaseInfo[]> = {};
      for (const clase of (allClases || [])) {
        if (!moduloIds.includes(clase.modulo_id)) continue;
        if (!clasesByModulo[clase.modulo_id]) clasesByModulo[clase.modulo_id] = [];
        clasesByModulo[clase.modulo_id].push({ id: clase.id, cohorte: (clase as any).cohorte });
      }

      // 2. Fetch all approved cupo assignments for allowed levels
      const { data: asignaciones } = await supabase
        .from("asignacion_cupos")
        .select(`
          emprendimiento_id,
          nivel,
          cohorte,
          emprendimientos (
            id,
            nombre,
            user_id,
            usuarios (
              id,
              nombres,
              apellidos,
              avatar_url
            )
          )
        `)
        .in("nivel", allowedNiveles)
        .eq("estado", "aprobado");

      // Group students by nivel (with cohorte)
      const studentsByNivel: Record<string, Array<{ user_id: string; nombres: string; apellidos: string; avatar_url: string | null; emprendimiento_nombre: string; cohorte: number }>> = {};
      const allStudentUserIds: string[] = [];

      for (const asig of (asignaciones || [])) {
        const emp = asig.emprendimientos as any;
        if (!emp?.usuarios) continue;
        const usuario = emp.usuarios;
        if (!studentsByNivel[asig.nivel]) studentsByNivel[asig.nivel] = [];
        studentsByNivel[asig.nivel].push({
          user_id: usuario.id,
          nombres: usuario.nombres || "",
          apellidos: usuario.apellidos || "",
          avatar_url: usuario.avatar_url,
          emprendimiento_nombre: emp.nombre || "",
          cohorte: (asig as any).cohorte,
        });
        if (!allStudentUserIds.includes(usuario.id)) allStudentUserIds.push(usuario.id);
      }

      // 3. Fetch ALL progress records for all relevant classes in ONE query
      const allClaseIds = Object.values(clasesByModulo).flatMap(arr => arr.map(c => c.id));
      let allProgreso: Array<{ user_id: string; clase_id: string; completado: boolean }> = [];
      
      if (allClaseIds.length > 0 && allStudentUserIds.length > 0) {
        const chunkSize = 500;
        const progresoPromises = [];
        for (let i = 0; i < allStudentUserIds.length; i += chunkSize) {
          const userChunk = allStudentUserIds.slice(i, i + chunkSize);
          progresoPromises.push(
            supabase
              .from("progreso_usuario")
              .select("user_id, clase_id, completado")
              .in("user_id", userChunk)
              .in("clase_id", allClaseIds)
          );
        }
        const progresoResults = await Promise.all(progresoPromises);
        for (const { data } of progresoResults) {
          if (data) allProgreso.push(...data);
        }
      }

      const progresoMap = new Set<string>();
      for (const p of allProgreso) {
        if (p.completado) progresoMap.add(`${p.user_id}:${p.clase_id}`);
      }

      // Helper: a class applies to a student if no cohorte set, or student's cohorte is included
      const claseApplies = (clase: ClaseInfo, studentCohorte: number) => {
        if (!clase.cohorte || clase.cohorte.length === 0) return true;
        return clase.cohorte.includes(studentCohorte);
      };

      // 4. Build result
      const resultado: Record<NivelEmprendimiento, ModuleWithProgress[]> = {
        Starter: [],
        Growth: [],
        Scale: [],
      };

      for (const modulo of filteredModulos) {
        if (!modulo.nivel) continue;
        const clasesArr = clasesByModulo[modulo.id] || [];
        const students = studentsByNivel[modulo.nivel] || [];

        const estudiantes: StudentProgress[] = students.map(student => {
          // Only classes applicable to the student's cohorte
          const applicable = clasesArr.filter(c => claseApplies(c, student.cohorte));
          const total = applicable.length;
          const clasesCompletadas = applicable.filter(c => progresoMap.has(`${student.user_id}:${c.id}`)).length;
          const progresoTotal = total > 0 ? (clasesCompletadas / total) * 100 : 0;
          return {
            ...student,
            progreso_porcentaje: Math.round(progresoTotal),
          };
        });

        const progresoPromedio = estudiantes.length > 0
          ? estudiantes.reduce((sum, e) => sum + e.progreso_porcentaje, 0) / estudiantes.length
          : 0;

        resultado[modulo.nivel].push({
          id: modulo.id,
          titulo: modulo.titulo,
          total_clases: clasesArr.length,
          progreso_promedio: Math.round(progresoPromedio),
          estudiantes,
        });
      }

      return resultado;
    },
    enabled: hasAccess && !nivelesLoading && allowedNiveles.length > 0,
  });

  const [selectedExportNiveles, setSelectedExportNiveles] = useState<NivelEmprendimiento[]>([]);

  // Build export data for operators
  const { data: exportData, refetch: refetchExport } = useQuery({
    queryKey: ["estudiantes-export-data", selectedExportNiveles],
    queryFn: async () => {
      const nivelesParaExportar = selectedExportNiveles.length > 0 ? selectedExportNiveles : allowedNiveles;
      
      const { data: cupos } = await supabase
        .from("asignacion_cupos")
        .select(`
          *,
          emprendimientos (
            *,
            usuarios (*),
            equipos (*),
            proyecciones (*),
            financiamientos (*),
            diagnosticos (*)
          )
        `)
        .eq("estado", "aprobado")
        .in("nivel", nivelesParaExportar);

      if (!cupos) return [];

      const emprendimientoIds = cupos.map(c => c.emprendimiento_id);
      const userIds = cupos.map((c: any) => c.emprendimientos?.user_id).filter(Boolean);
      
      const [{ data: autorizaciones }, { data: evaluaciones }, { data: acudientes }, { data: miembros }] = await Promise.all([
        supabase.from("autorizaciones").select("*").in("user_id", userIds),
        supabase.from("evaluaciones").select("*").in("emprendimiento_id", emprendimientoIds),
        supabase.from("acudientes").select("*").in("menor_id", userIds),
        supabase.from("emprendimiento_miembros").select("*").in("emprendimiento_id", emprendimientoIds),
      ]);

      // Fetch co-founder user details
      const cofundadorUserIds = miembros?.map(m => m.user_id).filter(id => !userIds.includes(id)) || [];
      let cofundadorUsuarios: any[] = [];
      if (cofundadorUserIds.length > 0) {
        const { data: cofUsers } = await supabase
          .from("usuarios")
          .select("id, nombres, apellidos, email, celular")
          .in("id", cofundadorUserIds);
        cofundadorUsuarios = cofUsers || [];
      }

      const allModulos = modulosData || { Starter: [], Growth: [], Scale: [] };

      return cupos.map((cupo: any) => {
        const emp = cupo.emprendimientos;
        if (!emp || !emp.usuarios) return null;
        const usuario = emp.usuarios;
        const autorizacion = autorizaciones?.find((a) => a.user_id === usuario.id);
        const acudiente = acudientes?.find((a) => a.menor_id === usuario.id);
        const equipo = emp.equipos?.[0];
        const proyeccion = emp.proyecciones?.[0];
        const financiamiento = emp.financiamientos?.[0];
        const diagnostico = emp.diagnosticos?.[0];
        const userEvals = evaluaciones?.filter((e) => e.emprendimiento_id === emp.id) || [];

        // Get co-founders for this emprendimiento
        const empMiembros = miembros?.filter(m => m.emprendimiento_id === emp.id) || [];
        const cofundadoresList = empMiembros
          .map(m => {
            const cofUser = cofundadorUsuarios.find(u => u.id === m.user_id);
            if (!cofUser) return null;
            return {
              nombres: cofUser.nombres || "",
              apellidos: cofUser.apellidos || "",
              email: cofUser.email || "",
              celular: cofUser.celular || "",
            };
          })
          .filter(Boolean) as Array<{ nombres: string; apellidos: string; email: string; celular: string }>;

        const nivelModulos = allModulos[cupo.nivel as NivelEmprendimiento] || [];
        const totalModulos = nivelModulos.length;
        const studentInModulos = nivelModulos.map((m) => {
          const st = m.estudiantes.find((s) => s.user_id === usuario.id);
          return st?.progreso_porcentaje || 0;
        });
        const avgProgress = totalModulos > 0
          ? Math.round(studentInModulos.reduce((a, b) => a + b, 0) / totalModulos)
          : 0;

        return {
          id: usuario.id,
          nombres: usuario.nombres || "",
          apellidos: usuario.apellidos || "",
          email: usuario.email || "",
          created_at: usuario.created_at,
          celular: usuario.celular || "",
          numero_identificacion: usuario.numero_identificacion || "",
          departamento: usuario.departamento || "",
          municipio: usuario.municipio || "",
          tipo_documento: usuario.tipo_documento || undefined,
          genero: usuario.genero || undefined,
          direccion: usuario.direccion || undefined,
          ano_nacimiento: usuario.ano_nacimiento || undefined,
          identificacion_etnica: usuario.identificacion_etnica || undefined,
          biografia: usuario.biografia || undefined,
          nivel_ingles: usuario.nivel_ingles || undefined,
          menor_de_edad: usuario.menor_de_edad,
          autorizaciones: autorizacion ? {
            tratamiento_datos: autorizacion.tratamiento_datos,
            datos_sensibles: autorizacion.datos_sensibles,
            correo: autorizacion.correo,
            celular: autorizacion.celular,
          } : undefined,
          acudiente: acudiente ? {
            nombres: acudiente.nombres || "",
            apellidos: acudiente.apellidos || "",
            email: acudiente.email || "",
            celular: acudiente.celular || "",
            relacion_con_menor: acudiente.relacion_con_menor || "",
            tipo_documento: acudiente.tipo_documento || undefined,
            numero_identificacion: acudiente.numero_identificacion || undefined,
          } : undefined,
          emprendimiento: {
            id: emp.id,
            nombre: emp.nombre || "",
            descripcion: emp.descripcion || "",
            categoria: emp.categoria || "",
            etapa: emp.etapa || "",
            nivel_definitivo: emp.nivel_definitivo || "",
            industria_vertical: emp.industria_vertical || undefined,
            alcance_mercado: emp.alcance_mercado || undefined,
            tipo_cliente: emp.tipo_cliente || undefined,
            pagina_web: emp.pagina_web || undefined,
            ano_fundacion: emp.ano_fundacion || undefined,
            nit: emp.nit || undefined,
            ventas_ultimo_ano: emp.ventas_ultimo_ano || undefined,
            valor_ventas: emp.valor_ventas || undefined,
            nivel_innovacion: emp.nivel_innovacion || undefined,
            integracion_tecnologia: emp.integracion_tecnologia || undefined,
            plan_negocios: emp.plan_negocios || undefined,
            formalizacion: emp.formalizacion ?? undefined,
            estado_unidad_productiva: emp.estado_unidad_productiva || undefined,
          },
          cupo: {
            id: cupo.id,
            nivel: cupo.nivel,
            cohorte: cupo.cohorte,
            estado: cupo.estado || "pendiente",
            fecha_asignacion: cupo.fecha_asignacion || "",
            notas: cupo.notas || undefined,
          },
          equipo: equipo ? {
            equipo_total: equipo.equipo_total || 0,
            fundadoras: equipo.fundadoras || 0,
            colaboradoras: equipo.colaboradoras || 0,
            equipo_tecnico: equipo.equipo_tecnico || false,
            personas_full_time: equipo.personas_full_time || undefined,
            colaboradores_jovenes: equipo.colaboradores_jovenes || undefined,
            tipo_decisiones: equipo.tipo_decisiones || undefined,
            organigrama: equipo.organigrama || undefined,
          } : undefined,
          proyecciones: proyeccion ? {
            principales_objetivos: proyeccion.principales_objetivos || "",
            desafios: proyeccion.desafios || "",
            impacto: proyeccion.impacto || "",
            acciones_crecimiento: proyeccion.acciones_crecimiento || undefined,
            decisiones_acciones_crecimiento: proyeccion.decisiones_acciones_crecimiento ?? undefined,
            intencion_internacionalizacion: proyeccion.intencion_internacionalizacion ?? undefined,
          } : undefined,
          financiamiento: financiamiento ? {
            busca_financiamiento: financiamiento.busca_financiamiento || "",
            monto_buscado: financiamiento.monto_buscado || "",
            financiamiento_previo: financiamiento.financiamiento_previo,
            monto_recibido: financiamiento.monto_recibido || undefined,
            tipo_actor: financiamiento.tipo_actor || undefined,
            tipo_inversion: financiamiento.tipo_inversion || undefined,
            etapa: financiamiento.etapa || undefined,
          } : undefined,
          diagnostico: diagnostico ? {
            contenido: diagnostico.contenido || "",
            updated_at: diagnostico.updated_at,
          } : undefined,
          evaluaciones: userEvals.length,
          evaluaciones_detalle: userEvals.map((ev) => ({
            id: ev.id,
            tipo_evaluacion: ev.tipo_evaluacion,
            puntaje: Number(ev.puntaje) || 0,
            puntaje_impacto: Number(ev.puntaje_impacto) || 0,
            puntaje_equipo: Number(ev.puntaje_equipo) || 0,
            puntaje_innovacion_tecnologia: Number(ev.puntaje_innovacion_tecnologia) || 0,
            puntaje_ventas: Number(ev.puntaje_ventas) || 0,
            puntaje_referido_regional: Number(ev.puntaje_referido_regional) || 0,
            puntaje_proyeccion_financiacion: Number(ev.puntaje_proyeccion_financiacion) || 0,
            impacto_texto: ev.impacto_texto || "",
            equipo_texto: ev.equipo_texto || "",
            innovacion_tecnologia_texto: ev.innovacion_tecnologia_texto || "",
            ventas_texto: ev.ventas_texto || "",
            proyeccion_financiacion_texto: ev.proyeccion_financiacion_texto || "",
            comentarios_adicionales: ev.comentarios_adicionales || "",
            nivel: ev.nivel || "",
            cumple_ubicacion: ev.cumple_ubicacion ?? true,
            cumple_equipo_minimo: ev.cumple_equipo_minimo ?? false,
            cumple_dedicacion: ev.cumple_dedicacion ?? false,
            cumple_interes: ev.cumple_interes ?? false,
            created_at: ev.created_at,
          })),
          cofundadores: cofundadoresList.length > 0 ? cofundadoresList : undefined,
          _progreso_promedio: avgProgress,
        } as CandidatoData & { _progreso_promedio?: number };
      }).filter(Boolean) as CandidatoData[];
    },
    enabled: hasAccess && isOperador && !!modulosData && exportModalOpen,
  });

  if (loading || isLoading || nivelesLoading) {
    return (
      <Layout>
        <div className="flex items-center justify-center min-h-screen">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
        </div>
      </Layout>
    );
  }

  if (!hasAccess) {
    return <RoleRedirect />;
  }

  const renderNivelContent = (nivel: NivelEmprendimiento) => {
    const modulos = modulosData?.[nivel] || [];

    if (modulos.length === 0) {
      return (
        <Card>
          <CardContent className="py-8">
            <p className="text-center text-muted-foreground">
              No hay módulos creados para este nivel
            </p>
          </CardContent>
        </Card>
      );
    }

    return (
      <div className="space-y-6">
        {modulos.map((modulo) => (
          <Card key={modulo.id}>
            <CardHeader>
              <div className="flex items-start justify-between gap-4">
                <div className="flex-1 min-w-0">
                  <CardTitle>{modulo.titulo}</CardTitle>
                  <CardDescription>
                    {modulo.total_clases} clases • Progreso promedio: {modulo.progreso_promedio}%
                  </CardDescription>
                </div>
                {isAdmin && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => handleDownloadModuloZip(modulo.id, modulo.titulo)}
                    disabled={downloadingModuloId === modulo.id}
                  >
                    {downloadingModuloId === modulo.id
                      ? <Loader2 className="h-4 w-4 animate-spin mr-2" />
                      : <Archive className="h-4 w-4 mr-2" />}
                    {downloadingModuloId === modulo.id
                      ? (downloadProgress || "Preparando…")
                      : "Descargar entregables (ZIP)"}
                  </Button>
                )}
              </div>
              <Progress value={modulo.progreso_promedio} className="mt-2" />
            </CardHeader>
            <CardContent>
              {modulo.estudiantes.length === 0 ? (
                <p className="text-muted-foreground text-center py-4">
                  No hay estudiantes asignados a este nivel
                </p>
              ) : (
                <div className="space-y-4">
                  {modulo.estudiantes.map((estudiante) => (
                    <div
                      key={estudiante.user_id}
                      className="flex items-center gap-4 p-4 border border-border rounded-lg"
                    >
                      <div className="flex-shrink-0">
                        {estudiante.avatar_url ? (
                          <img
                            src={Thumb.avatar(estudiante.avatar_url)}
                            alt={`${estudiante.nombres} ${estudiante.apellidos}`}
                            className="w-12 h-12 rounded-full object-cover"
                            loading="lazy"
                            decoding="async"
                          />
                        ) : (
                          <div className="w-12 h-12 rounded-full bg-primary/10 flex items-center justify-center">
                            <span className="text-primary font-semibold">
                              {estudiante.nombres.charAt(0)}
                              {estudiante.apellidos.charAt(0)}
                            </span>
                          </div>
                        )}
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="font-medium text-foreground">
                          {estudiante.nombres} {estudiante.apellidos}
                        </p>
                        <p className="text-sm text-muted-foreground truncate">
                          {estudiante.emprendimiento_nombre}
                        </p>
                        <div className="mt-2 flex items-center gap-3">
                          <Progress value={estudiante.progreso_porcentaje} className="flex-1" />
                          <span className="text-sm font-medium text-foreground min-w-[3rem] text-right">
                            {estudiante.progreso_porcentaje}%
                          </span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        ))}
      </div>
    );
  };

  const defaultTab = allowedNiveles[0] || "Starter";

  return (
    <Layout>
      <div className="mx-auto max-w-7xl p-6 space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-bold text-foreground mb-2">Progreso de Estudiantes</h1>
            <p className="text-muted-foreground">
              {isOperador && !isAdmin
                ? `Nivel${operadorNiveles.length > 1 ? "es" : ""}: ${operadorNiveles.join(", ")}`
                : "Visualiza el progreso de los estudiantes con cupo aprobado por nivel"
              }
            </p>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setAsistenciaModalOpen(true)}>
              <Download className="mr-2 h-4 w-4" />
              Exportar Asistencia
            </Button>
            {(isOperador && !isAdmin) && (
              <Button variant="outline" onClick={() => setExportModalOpen(true)}>
                <Download className="mr-2 h-4 w-4" />
                Exportar Estudiantes
              </Button>
            )}
            {isAdmin && (
              <Button onClick={() => setModalOpen(true)}>
                <Send className="mr-2 h-4 w-4" />
                Enviar Notificaciones
              </Button>
            )}
          </div>
        </div>

        <Tabs defaultValue={defaultTab} className="space-y-6">
          <TabsList className={`grid w-full grid-cols-${allowedNiveles.length}`}>
            {allowedNiveles.map((nivel) => (
              <TabsTrigger key={nivel} value={nivel}>Nivel {nivel}</TabsTrigger>
            ))}
          </TabsList>

          {allowedNiveles.map((nivel) => (
            <TabsContent key={nivel} value={nivel}>
              {renderNivelContent(nivel)}
            </TabsContent>
          ))}
        </Tabs>

        {isAdmin && (
          <NotificacionesModal open={modalOpen} onOpenChange={setModalOpen} />
        )}

        <ExportAsistenciaModal
          open={asistenciaModalOpen}
          onClose={() => setAsistenciaModalOpen(false)}
          allowedNiveles={allowedNiveles}
        />

        {isOperador && !isAdmin && (
          <ExportOptionsModal
            candidatos={exportData || []}
            open={exportModalOpen}
            onClose={() => setExportModalOpen(false)}
            includeProgress
            allowedNiveles={allowedNiveles}
            selectedNiveles={selectedExportNiveles}
            onNivelesChange={(niveles) => {
              setSelectedExportNiveles(niveles as NivelEmprendimiento[]);
            }}
          />
        )}
      </div>
    </Layout>
  );
};

export default Estudiantes;
