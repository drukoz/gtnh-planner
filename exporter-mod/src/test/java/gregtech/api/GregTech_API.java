package gregtech.api;

/**
 * A fake older-generation {@code GregTech_API}, for GtReflect's fallback: its array is longer than the fake
 * {@link GregTechAPI}'s, so an id only the old API has proves the fallback reads it.
 */
public class GregTech_API {

    public static final Object[] METATILEENTITIES = new Object[128];

    private GregTech_API() {}
}
