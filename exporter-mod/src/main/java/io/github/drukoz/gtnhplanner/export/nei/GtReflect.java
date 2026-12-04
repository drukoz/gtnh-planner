package io.github.drukoz.gtnhplanner.export.nei;

import java.lang.reflect.Array;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.Collection;

/**
 * GregTech data read reflectively, for both class-name generations: GT 2.7+ ({@code gregtech.api.GregTechAPI},
 * {@code gregtech.api.util.GTRecipe}) and older ({@code gregtech.api.GregTech_API},
 * {@code gregtech.api.util.GT_Recipe}). The recipe fields ({@code mEUt}, {@code mDuration}, {@code mSpecialValue}),
 * the recipe map's {@code unlocalizedName}, the {@code METATILEENTITIES} array and an MTE's {@code mTier} carry the
 * same names in both generations, so one field walk reads both; where the generations differ (the API class, the
 * return type of {@code getAvailableRecipeMaps}) both forms are tried. Nothing here names a GregTech class in
 * source: every class is loaded by its name, and a pack whose GregTech lacks a member simply leaves its field out
 * of the dump.
 */
public final class GtReflect {

    /** The registry name of GT's machine block item; its damage is the metatile id. */
    public static final String MACHINE_ITEM = "gregtech:gt.blockmachines";

    /**
     * One recipe's electric cost, run time and special value, each {@code null} when the recipe (or its class
     * generation) does not carry it.
     */
    public static final class Rates {

        public final Integer eut;
        public final Integer duration;
        public final Integer specialValue;

        Rates(Integer eut, Integer duration, Integer specialValue) {
            this.eut = eut;
            this.duration = duration;
            this.specialValue = specialValue;
        }
    }

    private GtReflect() {}

    /**
     * The rates of a NEI cached recipe: the value of its field {@code mRecipe} (GT's recipe object, in both
     * generations {@code GTRecipe}/{@code GT_Recipe}) read for {@code mEUt}, {@code mDuration} and
     * {@code mSpecialValue}. {@code null} when the cached recipe holds no such recipe.
     */
    public static Rates ratesOf(Object cachedRecipe) {
        Object recipe = fieldOf(cachedRecipe, "mRecipe");
        if (recipe == null) return null;
        Integer eut = intFieldOf(recipe, "mEUt");
        Integer duration = intFieldOf(recipe, "mDuration");
        Integer special = intFieldOf(recipe, "mSpecialValue");
        if (eut == null && duration == null && special == null) return null;
        return new Rates(eut, duration, special);
    }

    /**
     * The GT recipe map's unlocalized name of a recipe handler ({@code gt.recipe.macerator}), read from its field
     * {@code recipeMap} / {@code map} / {@code mRecipeMap} (whose {@code unlocalizedName} is a field in GT 2.7+ and
     * a getter in older GT) or its {@code mRecipeMapName}. {@code null} for a handler that is not GregTech's.
     */
    public static String mapNameOf(Object handler) {
        Object name = fieldOf(handler, "mRecipeMapName");
        if (name instanceof String && !((String) name).isEmpty()) return (String) name;
        for (String fieldName : new String[] {"recipeMap", "map", "mRecipeMap"}) {
            Object map = fieldOf(handler, fieldName);
            if (map == null) continue;
            Object un = fieldOf(map, "unlocalizedName");
            if (un instanceof String && !((String) un).isEmpty()) return (String) un;
            String got = callStringIfNoArgs(map, "getUnlocalizedName");
            if (got != null && !got.isEmpty()) return got;
        }
        return null;
    }

    /** Whether the handler is GregTech's (it has a recipe map): its recipes run on EU. */
    public static boolean isGtHandler(Object handler) {
        return mapNameOf(handler) != null;
    }

    /**
     * The GT prototype metatile entity of this id: {@code METATILEENTITIES[id]} of {@code GregTechAPI} (GT 2.7+)
     * or {@code GregTech_API} (older). {@code null} when GT is absent, the id is out of range, or the slot is free.
     */
    public static Object metaTileEntity(int id) {
        for (String api : new String[] {"gregtech.api.GregTechAPI", "gregtech.api.GregTech_API"}) {
            Class<?> cls = loadOrNull(api);
            if (cls == null) continue;
            Field f = declaredField(cls, "METATILEENTITIES");
            if (f == null) continue;
            Object array = read(f, null);
            if (array == null || !array.getClass().isArray()) continue;
            int len = Array.getLength(array);
            if (id >= 0 && id < len) return Array.get(array, id);
            // the id is beyond this generation's array: try the other API class before giving up
        }
        return null;
    }

    /** The tier of a tiered GT machine ({@code MTETieredMachineBlock.mTier} / {@code MTE_TieredMachineBlock.mTier}). */
    public static Integer tierOf(Object mte) {
        return intFieldOf(mte, "mTier");
    }

    /**
     * The voltage of a tier of GT's standard ladder: 8 EU/t at ULV, times 4 per tier — the values of GT's own
     * {@code V} array in both generations.
     */
    public static long voltageOf(int tier) {
        int t = Math.max(0, Math.min(tier, 14));
        return 8L << (2 * t);
    }

    /**
     * The amperage of the machine's first recipe map: {@code getAvailableRecipeMaps()}, a {@code Collection} in
     * GT 2.7+ and an array in older GT, then {@code getAmperage()} of its first map.
     */
    public static Integer ampsOf(Object mte) {
        Method m = findMethod(mte.getClass(), "getAvailableRecipeMaps");
        if (m == null) return null;
        Object maps = invokeQuietly(m, mte);
        Object first = firstOf(maps);
        if (first == null) return null;
        Method amps = findMethod(first.getClass(), "getAmperage");
        if (amps == null) return null;
        Object v = invokeQuietly(amps, first);
        return v instanceof Integer ? (Integer) v : null;
    }

    /**
     * What kind of machine this is, from its class hierarchy: {@code steam} (a steam machine or boiler),
     * {@code generator} (a generator, engine or turbine), {@code multiblock}, {@code basic}, else {@code other}.
     * Steam and generator names win over the base machines they extend, in both class-name generations.
     */
    public static String kindOf(Object mte) {
        boolean multiblock = false;
        boolean basic = false;
        for (Class<?> c = mte.getClass(); c != null; c = c.getSuperclass()) {
            String n = c.getSimpleName();
            String u = n.replace("_", ""); // MTE_SteamMacerator and MTESteamMacerator read the same here
            if (u.startsWith("MTESteam") || u.contains("Boiler")) return "steam";
            if (u.contains("Generator") || u.contains("Engine") || u.contains("Turbine")) return "generator";
            if (u.equals("MTEMultiBlockBase")) multiblock = true;
            if (u.equals("MTEBasicMachine")) basic = true;
        }
        if (multiblock) return "multiblock";
        if (basic) return "basic";
        return "other";
    }

    /** The value of the field {@code name} of this object's class hierarchy, or {@code null}. */
    public static Object fieldOf(Object o, String name) {
        if (o == null) return null;
        Field f = declaredField(o.getClass(), name);
        return f == null ? null : read(f, o);
    }

    /** The int ({@code int}/{@code byte}/{@code short}/{@code long}) field of this object's class hierarchy. */
    public static Integer intFieldOf(Object o, String name) {
        Object v = fieldOf(o, name);
        return v instanceof Number ? ((Number) v).intValue() : null;
    }

    /** Walks classes and interfaces for a no-argument public method of this name. */
    private static Method findMethod(Class<?> cls, String name) {
        for (Class<?> c = cls; c != null; c = c.getSuperclass()) {
            for (Class<?> i = c; i != null; i = i.getSuperclass()) {
                for (Class<?> k : i.getInterfaces()) {
                    Method m = noArgMethod(k, name);
                    if (m != null) return m;
                }
            }
            Method m = noArgMethod(c, name);
            if (m != null) return m;
        }
        return null;
    }

    private static Method noArgMethod(Class<?> cls, String name) {
        try {
            Method m = cls.getMethod(name);
            return m;
        } catch (NoSuchMethodException | LinkageError e) { // a method whose return type is a side's class
            return null;
        }
    }

    private static String callStringIfNoArgs(Object o, String name) {
        Method m = findMethod(o.getClass(), name);
        if (m == null) return null;
        Object v = invokeQuietly(m, o);
        return v instanceof String ? (String) v : null;
    }

    /** The first element of a {@code Collection} or of an array, or {@code null}. */
    private static Object firstOf(Object maps) {
        if (maps instanceof Collection) {
            for (Object o : (Collection<?>) maps) {
                if (o != null) return o;
            }
            return null;
        }
        if (maps != null && maps.getClass().isArray()) {
            int len = Array.getLength(maps);
            for (int i = 0; i < len; i++) {
                Object o = Array.get(maps, i);
                if (o != null) return o;
            }
        }
        return null;
    }

    /**
     * The declared field {@code name} along {@code cls}'s hierarchy, accessible, or {@code null}. A class of the
     * other side of the client/server split can answer with {@link NoClassDefFoundError}, so every hierarchy step
     * is guarded.
     */
    private static Field declaredField(Class<?> cls, String name) {
        for (Class<?> c = cls; c != null; c = c.getSuperclass()) {
            try {
                Field f = c.getDeclaredField(name);
                f.setAccessible(true);
                return f;
            } catch (NoSuchFieldException | LinkageError e) {
                // this class has no such field, or naming it needs a class this side lacks
            }
        }
        return null;
    }

    private static Object read(Field f, Object o) {
        try {
            return f.get(o);
        } catch (ReflectiveOperationException | LinkageError e) {
            return null;
        }
    }

    private static Object invokeQuietly(Method m, Object o) {
        try {
            m.setAccessible(true);
            return m.invoke(o);
        } catch (ReflectiveOperationException | LinkageError e) {
            return null;
        }
    }

    private static Class<?> loadOrNull(String name) {
        try {
            return Class.forName(name, false, GtReflect.class.getClassLoader());
        } catch (ClassNotFoundException | LinkageError e) {
            return null;
        }
    }
}
